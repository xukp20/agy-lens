(() => {
  "use strict";
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});
/**
 * AGY Lens — Module 7: Quota Alignment, 5h/7d Dual-Track UI & Weight Calibration Lab.
 */
function createQuotaUi(ctx) {
  const {
    state,
    t,
    isReadOnlyMode,
    renderCustomDropdown,
    renderQuotaAutoBar,
    fmt: {
      calibSubsetLabel,
      calibSubsetShort,
      clamp,
      esc,
      factorsToSubsetKey,
      fmtMultWithSe,
      fmtPctDirect,
      fmtRelTime,
      fmtResetClock,
      fmtTimeShort,
      fmtUsd,
      getAccountById,
      getAccountDisplayName,
      getDefaultQuotaFormAccountId,
      getFormCapturedAtMs,
      getInheritableResetAt,
      helpTip,
      isMultiAccountActive,
      num,
      parseResetInput,
      poolLabel,
      safeColor,
      shortModelName,
      subsetKeyToFactors,
    },
  } = ctx;

  function fmtClockShort(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '';
    const d = new Date(Number(ms));
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtCycleSpanShort(s) {
    if (!s || s.cycleWindowStart == null || s.cycleResetAt == null) return '';
    const startMs = Number(s.cycleWindowStart);
    const endMs = Number(s.cycleResetAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return '';
    if (s.windowType === '5h') {
      const ds = new Date(startMs);
      const de = new Date(endMs);
      const sameDay =
        ds.getFullYear() === de.getFullYear() &&
        ds.getMonth() === de.getMonth() &&
        ds.getDate() === de.getDate();
      if (sameDay) return `${fmtClockShort(startMs)} – ${fmtClockShort(endMs)}`;
      return `${fmtTimeShort(startMs)} – ${fmtTimeShort(endMs)}`;
    }
    const endStr =
      s.cycleInferred &&
      s.cycleResetEarliest != null &&
      s.cycleResetLatest != null &&
      s.cycleResetLatest - s.cycleResetEarliest > 30 * 60 * 1000
        ? `${fmtTimeShort(s.cycleResetEarliest)}~${fmtTimeShort(s.cycleResetLatest)}`
        : fmtTimeShort(endMs);
    return `${fmtTimeShort(startMs)} – ${endStr}`;
  }

  function fmtResetEndShort(s) {
    if (!s || s.cycleResetAt == null) return '';
    const endMs = Number(s.cycleResetAt);
    if (!Number.isFinite(endMs)) return '';
    if (s.windowType === '5h') {
      const now = new Date();
      const de = new Date(endMs);
      const sameDay =
        now.getFullYear() === de.getFullYear() &&
        now.getMonth() === de.getMonth() &&
        now.getDate() === de.getDate();
      const timeStr = sameDay ? fmtClockShort(endMs) : fmtTimeShort(endMs);
      return t('quota.resetAt', { time: timeStr });
    }
    const endStr =
      s.cycleInferred &&
      s.cycleResetEarliest != null &&
      s.cycleResetLatest != null &&
      s.cycleResetLatest - s.cycleResetEarliest > 30 * 60 * 1000
        ? `${fmtTimeShort(s.cycleResetEarliest)}~${fmtTimeShort(s.cycleResetLatest)}`
        : fmtTimeShort(endMs);
    return t('quota.resetAt', { time: endStr });
  }

  function fmtDurationCompact(ms) {
    if (ms == null || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
    const totalMin = Math.round(Number(ms) / 60000);
    if (totalMin < 1) return '<1m';
    if (totalMin < 60) return `${totalMin}m`;
    const totalHours = Math.floor(totalMin / 60);
    const remMin = totalMin % 60;
    if (totalHours < 24) return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
    const days = Math.floor(totalHours / 24);
    const remHours = totalHours % 24;
    return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
  }

  function renderCycleDrillBtn(startMs, endMs, { ghost = false } = {}) {
    if (startMs == null || endMs == null) return '';
    const s = Math.round(Number(startMs));
    const e = Math.round(Number(endMs));
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return '';
    const cls = ghost ? 'quota-filter-btn' : 'quota-drill-btn';
    return `<button type="button" class="${cls}" data-action="filter-cycle-range" data-start-ms="${s}" data-end-ms="${e}" data-stop-card title="${esc(t('quota.drillCycleTitle'))}">
      <svg class="icon" width="10" height="10" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3.5h12l-4.5 5.2v3.8l-3 1.3V8.7L2 3.5z"/></svg>
      <span>${esc(t('quota.drillCycleBtn'))}</span>
    </button>`;
  }

  function formatHierTierShort(tier) {
    switch (String(tier || '').toLowerCase()) {
      case 'pro':
        return 'Pro';
      case 'ultra_5x':
        return 'Ultra 5×';
      case 'ultra_20x':
        return 'Ultra 20×';
      case 'pro_trial':
        return 'Pro Trial';
      case 'free':
        return 'Free';
      default:
        return '';
    }
  }

  function formatHierLayerShort(b, tier) {
    if (!b) return '';
    const tierShort = formatHierTierShort(tier);
    switch (b.layer) {
      case 'L0':
        return t('quotaEst.layerShortL0');
      case 'L1':
        return t('quotaEst.layerShortL1');
      case 'L2':
        return t('quotaEst.layerShortL2');
      case 'cross_window':
        return b.detail?.direction === '5h->7d'
          ? '5h→7d'
          : b.detail?.direction === '7d->5h'
            ? '7d→5h'
            : '5h↔7d';
      case 'L3':
        return tierShort
          ? t('quotaEst.layerShortL3Tier', { tier: tierShort })
          : t('quotaEst.layerShortL3');
      default:
        return b.layer || '';
    }
  }

  function formatHierLayerFull(b, tier) {
    if (!b) return '';
    const tierShort = formatHierTierShort(tier);
    switch (b.layer) {
      case 'L0':
        return t('quotaEst.layerFullL0');
      case 'L1':
        return t('quotaEst.layerFullL1');
      case 'L2':
        return t('quotaEst.layerFullL2');
      case 'cross_window': {
        const dir =
          b.detail?.direction === '5h->7d'
            ? '5h → 7d'
            : b.detail?.direction === '7d->5h'
              ? '7d → 5h'
              : '5h ↔ 7d';
        return t('quotaEst.layerFullCrossWin', { dir });
      }
      case 'L3':
        return tierShort ? `${t('quotaEst.layerFullL3')} (${tierShort})` : t('quotaEst.layerFullL3');
      default:
        return b.layer || '';
    }
  }

  function hierLayerToneClass(layer) {
    switch (layer) {
      case 'L0':
        return 'is-l0';
      case 'L1':
        return 'is-l1';
      case 'L2':
        return 'is-l2';
      case 'cross_window':
        return 'is-cw';
      case 'L3':
        return 'is-l3';
      default:
        return 'is-l3';
    }
  }

  function buildHierAttributionTooltip(hier, legacyEst) {
    if (!hier || !Array.isArray(hier.breakdown) || hier.breakdown.length === 0) return '';
    const lines = [t('quotaEst.attribTipTitle')];
    for (const b of hier.breakdown) {
      const name = formatHierLayerFull(b, hier.tier);
      const pctStr = Number.isFinite(Number(b.sharePct)) ? Number(b.sharePct).toFixed(1) : '0.0';
      let line = t('quotaEst.attribTipLayer', {
        name,
        pct: pctStr,
        usd: fmtUsd(b.poolUsd),
      });
      if (b.layer === 'L1' && b.detail?.cyclesUsed) {
        line += t('quotaEst.attribTipHistDetail', { n: b.detail.cyclesUsed });
      } else if (b.layer === 'L2' && b.detail?.accountsCount) {
        line += t('quotaEst.attribTipPeerDetail', { n: b.detail.accountsCount });
      } else if (b.layer === 'cross_window' && b.detail?.sourcePoolUsd != null) {
        line += t('quotaEst.attribTipCrossDetail', {
          srcUsd: fmtUsd(b.detail.sourcePoolUsd),
          ratio: Number(b.detail.ratio7dTo5h || 0).toFixed(2),
        });
      }
      lines.push(line);
    }
    if (hier.crossWindowDirection) {
      const dir = hier.crossWindowDirection === '5h->7d' ? '5h → 7d' : '7d → 5h';
      lines.push(t('quotaEst.attribTipCrossDir', { dir }));
    }
    if (legacyEst && legacyEst.estimatedPoolUsd != null) {
      if (legacyEst.ciLowUsd != null && legacyEst.ciHighUsd != null) {
        lines.push(
          t('quotaEst.attribTipLegacyCi', {
            usd: fmtUsd(legacyEst.estimatedPoolUsd),
            lo: fmtUsd(legacyEst.ciLowUsd),
            hi: fmtUsd(legacyEst.ciHighUsd),
          })
        );
      } else {
        lines.push(t('quotaEst.attribTipLegacy', { usd: fmtUsd(legacyEst.estimatedPoolUsd) }));
      }
    }
    if (hier.isColdStartPriorOnly) {
      lines.push(t('quotaEst.coldStartTip'));
    }
    return lines.join('\n');
  }

  function renderHierarchicalBreakdownBar(hier, legacyEst = null, { compact = true } = {}) {
    if (!hier || !Array.isArray(hier.breakdown) || hier.breakdown.length === 0) return '';
    const items = hier.breakdown.filter((b) => Number(b.sharePct) > 0);
    if (items.length === 0) return '';
    const sumPct = items.reduce((acc, b) => acc + Math.max(0, Number(b.sharePct) || 0), 0) || 100;
    const segsHtml = items
      .map((b) => {
        const w = ((Math.max(0, Number(b.sharePct) || 0) / sumPct) * 100).toFixed(2);
        return `<span class="hier-seg ${hierLayerToneClass(b.layer)}" style="width:${w}%"></span>`;
      })
      .join('');
    const legendParts = items.map(
      (b) => `${formatHierLayerShort(b, hier.tier)} ${Math.round(num(b.sharePct, 0))}%`
    );
    const legendText = `${t('quotaEst.approxPrefix')} ${legendParts.join(' · ')}`;
    const tip = buildHierAttributionTooltip(hier, legacyEst);
    const legacyLine =
      !compact && legacyEst?.estimatedPoolUsd != null
        ? `<span class="hier-legacy-ref num">${esc(t('quotaEst.attribLegacyLine', { usd: fmtUsd(legacyEst.estimatedPoolUsd) }))}</span>`
        : '';
    return `
      <div class="hier-attrib${compact ? ' is-compact' : ''}" data-tip="${esc(tip)}" data-tip-anchor="1" data-stop-card>
        <div class="hier-bar" aria-hidden="true">${segsHtml}</div>
        <div class="hier-legend-row num">
          <span class="hier-legend-text truncate">${esc(legendText)}</span>
          ${legacyLine}
        </div>
      </div>
    `;
  }

  function resolveEstimationSourceLabel(s, usedPrevRef) {
    if (!s) return t('quota.popSrcNone');
    if (usedPrevRef) return t('quota.popSrcPrevCycle');
    if (s.hierarchical?.isColdStartPriorOnly) return t('quotaEst.popSrcColdStart');
    if (s.hierarchical?.breakdown?.length) {
      const layers = s.hierarchical.breakdown
        .map((b) => formatHierLayerShort(b, s.hierarchical.tier))
        .filter(Boolean)
        .join('+');
      return t('quotaEst.popSrcHier', { layers });
    }
    if (s.estimation?.derivedFrom7d) return t('quota.popSrcDerived7d');
    if (s.estimation?.originBootstrap) return t('quota.popSrcOrigin');
    if (s.estimation?.estimatedPoolUsd != null) {
      return t('quota.popSrcCalib', { n: Math.max(1, num(s.estimation?.segmentsUsed, 1)) });
    }
    if (s.windowType === '5h' && s.coupling?.derived5hPoolUsd != null) {
      return t('quota.popSrcDerived7d');
    }
    if (s.cycleExpired && s.previousCycleEstimation?.estimatedPoolUsd != null) {
      return t('quota.popSrcPrevCycle');
    }
    return t('quota.popSrcNone');
  }

  function resolveTrackMetrics(s, mode) {
    const isIdle5h =
      s.windowType === '5h' &&
      (Boolean(s.cycleExpired) || (!s.latestAnchor && Boolean(s.cycleInferred))) &&
      s.cycleState === 'awaiting_activity' &&
      s.projectedRemainingPct == null;
    const isExpired = Boolean(s.cycleExpired);
    const cycleSpend =
      s.cycleWindowStart != null ? num(s.cycleSpendUsd, 0) : num(s.spendSinceLastUsd, 0);
    const prevCap =
      s.previousCycleEstimation?.estimatedPoolUsd != null &&
      Number(s.previousCycleEstimation.estimatedPoolUsd) > 0
        ? Number(s.previousCycleEstimation.estimatedPoolUsd)
        : null;
    const ownCap =
      s.estimation?.estimatedPoolUsd != null && Number(s.estimation.estimatedPoolUsd) > 0
        ? Number(s.estimation.estimatedPoolUsd)
        : null;
    const derived5hCap =
      s.windowType === '5h' &&
      s.coupling?.derived5hPoolUsd != null &&
      Number(s.coupling.derived5hPoolUsd) > 0
        ? Number(s.coupling.derived5hPoolUsd)
        : null;

    if (
      !isIdle5h &&
      !isExpired &&
      !s.latestAnchor &&
      s.cycleState === 'no_anchor_inferred' &&
      s.projectedRemainingPct != null &&
      Number.isFinite(Number(s.projectedRemainingPct))
    ) {
      const effRem = clamp(Number(s.projectedRemainingPct), 0, 100);
      const shownVal = mode === 'used' ? 100 - effRem : effRem;
      const healthCls = effRem <= 15 ? 'bad' : effRem <= 35 ? 'warn' : 'ok';
      return {
        isIdle5h: false,
        isExpired: false,
        isNoAnchorInferred: true,
        noPct: false,
        effRem,
        anchorRem: null,
        step: 0.1,
        isEstimated: true,
        usedPrevRef: false,
        driftPp: 0,
        solidWidth: shownVal,
        driftStart: 0,
        driftWidth: 0,
        healthCls,
        cycleSpend,
        estCapUsd:
          ownCap ??
          derived5hCap ??
          (s.hierarchical?.poolUsd != null ? Number(s.hierarchical.poolUsd) : null),
        paceTickPct: null,
        pctDisplay: fmtPctDirect(shownVal, 0.1),
      };
    }

    if (!isIdle5h && !isExpired && !s.latestAnchor && s.hierarchical?.poolUsd != null) {
      return {
        isIdle5h: false,
        isExpired: false,
        isColdStartNoAnchor: true,
        noPct: true,
        effRem: null,
        anchorRem: null,
        step: 1,
        isEstimated: true,
        usedPrevRef: false,
        driftPp: 0,
        solidWidth: 0,
        driftStart: 0,
        driftWidth: 0,
        healthCls: 'muted',
        cycleSpend,
        estCapUsd: ownCap ?? Number(s.hierarchical.poolUsd),
        paceTickPct: null,
        pctDisplay: '',
      };
    }

    if (isIdle5h) {
      const shownVal = mode === 'used' ? 0 : 100;
      return {
        isIdle5h: true,
        isExpired,
        noPct: false,
        effRem: 100,
        anchorRem: null,
        step: 1,
        isEstimated: false,
        usedPrevRef: false,
        driftPp: 0,
        solidWidth: shownVal,
        driftStart: 0,
        driftWidth: 0,
        healthCls: 'idle',
        cycleSpend: 0,
        estCapUsd: ownCap ?? derived5hCap ?? prevCap,
        paceTickPct: null,
        pctDisplay: fmtPctDirect(shownVal, 1),
      };
    }

    if (isExpired) {
      const hasBackendProj =
        s.projectedRemainingPct != null && Number.isFinite(Number(s.projectedRemainingPct));
      let effRem = null;
      let usedPrevRef = false;
      let estCapUsd = ownCap;

      if (hasBackendProj) {
        effRem = clamp(Number(s.projectedRemainingPct), 0, 100);
        if (estCapUsd == null) estCapUsd = derived5hCap ?? prevCap;
      } else if (s.cycleState === 'awaiting_activity') {
        effRem = 100;
        if (estCapUsd == null && prevCap != null) {
          estCapUsd = prevCap;
          usedPrevRef = true;
        }
      } else if (prevCap != null && cycleSpend > 0) {
        effRem = clamp(100 - (cycleSpend / prevCap) * 100, 0, 100);
        estCapUsd = prevCap;
        usedPrevRef = true;
      } else if (estCapUsd == null) {
        estCapUsd = prevCap ?? derived5hCap;
      }

      if (effRem == null) {
        return {
          isIdle5h: false,
          isExpired: true,
          noPct: true,
          effRem: null,
          anchorRem: null,
          step: 1,
          isEstimated: true,
          usedPrevRef: false,
          driftPp: 0,
          solidWidth: 0,
          driftStart: 0,
          driftWidth: 0,
          healthCls: 'muted',
          cycleSpend,
          estCapUsd,
          paceTickPct: null,
          pctDisplay: '',
        };
      }

      const isResetIdle = s.cycleState === 'awaiting_activity';
      const shownVal = mode === 'used' ? 100 - effRem : effRem;
      const healthCls = effRem <= 15 ? 'bad' : effRem <= 35 ? 'warn' : 'ok';
      return {
        isIdle5h: false,
        isExpired: true,
        isResetIdle,
        noPct: false,
        effRem,
        anchorRem: null,
        step: isResetIdle ? 1 : 0.1,
        isEstimated: !isResetIdle,
        usedPrevRef,
        driftPp: 0,
        solidWidth: shownVal,
        driftStart: 0,
        driftWidth: 0,
        healthCls,
        cycleSpend,
        estCapUsd,
        paceTickPct: null,
        pctDisplay: fmtPctDirect(shownVal, effRem === 100 ? 1 : 0.1),
      };
    }

    const latest = s.latestAnchor || {};
    const anchorRem = clamp(num(latest.remainingPct ?? latest.remaining_pct, 0), 0, 100);
    const step = num(latest.precisionStep ?? latest.precision_step, 1);
    const hasProj =
      s.projectedRemainingPct != null && Number.isFinite(Number(s.projectedRemainingPct));
    const isStaleSuppressed = Boolean(
      s.hierarchical?.bootstrapRejected || s.hierarchical?.cutoffSuppressed
    );
    if (isStaleSuppressed && !hasProj) {
      return {
        isIdle5h: false,
        isExpired: false,
        isBootstrapRejected: true,
        noPct: true,
        effRem: null,
        anchorRem,
        step,
        isEstimated: false,
        usedPrevRef: false,
        driftPp: 0,
        solidWidth: 0,
        driftStart: 0,
        driftWidth: 0,
        healthCls: 'muted',
        cycleSpend,
        estCapUsd: ownCap,
        paceTickPct: null,
        pctDisplay: '',
      };
    }
    const effRem = hasProj ? clamp(Number(s.projectedRemainingPct), 0, 100) : anchorRem;
    const driftPp = hasProj ? Math.max(0, anchorRem - effRem) : 0;
    const hasDrift = hasProj && driftPp >= 0.05;
    const shownVal = mode === 'used' ? 100 - effRem : effRem;
    const healthCls = effRem <= 15 ? 'bad' : effRem <= 35 ? 'warn' : 'ok';

    let solidWidth = 0;
    let driftStart = 0;
    let driftWidth = 0;
    if (mode === 'used') {
      const anchorUsed = 100 - anchorRem;
      const effUsed = 100 - effRem;
      solidWidth = Math.min(anchorUsed, effUsed);
      if (driftPp >= 0.25) {
        driftStart = solidWidth;
        driftWidth = Math.min(driftPp, Math.max(0, 100 - solidWidth));
      } else {
        solidWidth = effUsed;
      }
    } else {
      solidWidth = effRem;
      if (driftPp >= 0.25) {
        driftStart = effRem;
        driftWidth = Math.min(driftPp, Math.max(0, 100 - effRem));
      }
    }

    let paceTickPct = null;
    if (
      s.windowType === '7d' &&
      s.cycleWindowStart != null &&
      s.cycleResetAt != null &&
      Number(s.cycleResetAt) > Number(s.cycleWindowStart)
    ) {
      const elapsedFrac = clamp(
        (Date.now() - Number(s.cycleWindowStart)) /
          (Number(s.cycleResetAt) - Number(s.cycleWindowStart)),
        0,
        1
      );
      if (elapsedFrac > 0.02 && elapsedFrac < 0.98) {
        paceTickPct = mode === 'used' ? elapsedFrac * 100 : (1 - elapsedFrac) * 100;
      }
    }

    return {
      isIdle5h: false,
      isExpired: false,
      noPct: false,
      effRem,
      anchorRem,
      step,
      isEstimated: hasDrift,
      usedPrevRef: false,
      driftPp,
      solidWidth,
      driftStart,
      driftWidth,
      healthCls,
      cycleSpend,
      estCapUsd: ownCap,
      paceTickPct,
      pctDisplay: hasDrift ? fmtPctDirect(shownVal, 0.1) : fmtPctDirect(shownVal, step),
    };
  }

  function buildTrackHoverTip(s, m, mode) {
    if (m.isIdle5h) return t('quota.trackIdle5hTip');
    const lines = [];
    const modeLbl = mode === 'used' ? t('quota.used') : t('quota.remaining');

    if (m.isColdStartNoAnchor) {
      lines.push(t('quotaEst.coldStartTip'));
    } else if (m.isNoAnchorInferred) {
      lines.push(t('quota.trackTipNoAnchor5h', { usd: fmtUsd(m.cycleSpend) }));
    } else if (m.isExpired) {
      if (m.noPct) {
        lines.push(t('quota.trackTipNoRef', { usd: fmtUsd(m.cycleSpend) }));
      } else if (s.cycleState === 'awaiting_activity') {
        lines.push(
          s.officialResetAt
            ? t('quota.trackOfficialResetTip', { time: fmtTimeShort(s.officialResetAt) })
            : t('quota.cycleAwaiting')
        );
      } else if (m.usedPrevRef) {
        lines.push(t('quota.trackTipInferred'));
      } else if (s.estimation?.derivedFrom7d) {
        lines.push(
          t('quota.trackTipCap', {
            usd: fmtUsd(m.estCapUsd),
            src: resolveEstimationSourceLabel(s, false),
          })
        );
      }
    } else if (s.latestAnchor) {
      const capAt = num(s.latestAnchor.capturedAt ?? s.latestAnchor.captured_at, 0);
      const anchorVal = mode === 'used' ? 100 - m.anchorRem : m.anchorRem;
      const anchorPctStr = fmtPctDirect(anchorVal, m.step);
      const tailUsd = num(s.spendSinceLastUsd, 0);
      if (tailUsd >= 0.005) {
        lines.push(
          t('quota.trackTipAnchorDelta', {
            mode: modeLbl,
            pct: anchorPctStr,
            ago: fmtRelTime(capAt),
            usd: fmtUsd(tailUsd),
          })
        );
      } else {
        lines.push(
          t('quota.trackTipAnchor', {
            mode: modeLbl,
            pct: anchorPctStr,
            ago: fmtRelTime(capAt),
          })
        );
      }
    }

    if (m.estCapUsd != null && !(m.isExpired && s.estimation?.derivedFrom7d)) {
      const src = resolveEstimationSourceLabel(s, m.usedPrevRef);
      const ciLo = !m.isExpired ? s.estimation?.ciLowUsd : null;
      const ciHi = !m.isExpired ? s.estimation?.ciHighUsd : null;
      if (ciLo != null && Number.isFinite(Number(ciLo))) {
        const ciStr =
          ciHi != null && Number.isFinite(Number(ciHi))
            ? `${fmtUsd(ciLo)}–${fmtUsd(ciHi)}`
            : `${fmtUsd(ciLo)}+`;
        lines.push(t('quota.trackTipCapCi', { usd: fmtUsd(m.estCapUsd), ci: ciStr, src }));
      } else {
        lines.push(t('quota.trackTipCap', { usd: fmtUsd(m.estCapUsd), src }));
      }
    }

    if (
      s.windowType === '7d' &&
      !m.isExpired &&
      s.evenUsePaceRatio != null &&
      Number.isFinite(Number(s.evenUsePaceRatio))
    ) {
      const pr = Number(s.evenUsePaceRatio);
      const lbl = pr > 1.3 ? t('quota.paceFastBad') : pr > 1.05 ? t('quota.paceFastWarn') : t('quota.paceOk');
      lines.push(t('quota.trackTipPace', { ratio: pr.toFixed(2), lbl }));
    }

    return lines.join('\n');
  }

  function renderQuotaTrack(s, { primary, mode }) {
    const m = resolveTrackMetrics(s, mode);
    const tip = buildTrackHoverTip(s, m, mode);
    const modeLbl = mode === 'used' ? t('quota.used') : t('quota.remaining');
    const noPctText = m.isColdStartNoAnchor
      ? t('quotaEst.coldStartNoAnchor')
      : m.isBootstrapRejected
        ? t('quota.statusCal')
        : t('quota.trackNewCycleNoRef');
    const ariaLabel = m.noPct
      ? `${s.windowType} ${noPctText}`
      : `${s.windowType} ${modeLbl} ${m.isEstimated ? '~' : ''}${m.pctDisplay}`;

    const pctToneCls =
      m.isIdle5h || m.noPct
        ? 'muted'
        : m.healthCls === 'bad'
          ? 'bad'
          : m.healthCls === 'warn'
            ? 'warn'
            : '';

    const pctHtml = m.noPct
      ? `<span class="quota-track-status-text">${esc(noPctText)}</span>`
      : `<span class="quota-track-pct ${pctToneCls} num">${esc(`${m.isNoAnchorInferred ? '~' : ''}${m.pctDisplay}`)}</span>`;

    const spendHtml =
      m.estCapUsd != null
        ? `<span class="quota-track-spend num"><span class="quota-spend-used">${esc(fmtUsd(m.cycleSpend))}</span><span class="quota-spend-cap"> / ${esc(fmtUsd(m.estCapUsd))}</span></span>`
        : !m.isIdle5h
          ? `<span class="quota-track-spend num"><span class="quota-spend-used">${esc(fmtUsd(m.cycleSpend))}</span></span>`
          : '';

    const hasDriftSeg = m.driftWidth > 0;
    const fillCls = `quota-bar-fill ${m.healthCls}${hasDriftSeg ? ' has-drift' : ''}`;
    const driftCls = `quota-bar-drift ${m.healthCls}${m.solidWidth <= 0.01 ? ' is-solo' : ''}`;
    const driftHtml = hasDriftSeg
      ? `<div class="${driftCls}" style="left:${m.driftStart.toFixed(2)}%;width:${m.driftWidth.toFixed(2)}%"></div>`
      : '';
    const paceTickHtml =
      m.paceTickPct != null
        ? `<span class="quota-pace-tick" style="left:${m.paceTickPct.toFixed(2)}%" aria-hidden="true"></span>`
        : '';

    const resetStr = fmtResetEndShort(s);
    const footLeft = m.isIdle5h
      ? t('quota.trackIdle5h')
      : resetStr || (m.isExpired && s.cycleState === 'awaiting_activity' ? t('quota.trackNewCycleIdle') : '');
    const drillBtn = m.isIdle5h ? '' : renderCycleDrillBtn(s.cycleWindowStart, s.cycleResetAt, { ghost: true });

    const footHtml =
      footLeft || drillBtn
        ? `<div class="quota-track-foot">
            <span class="quota-track-cycle num truncate">${esc(footLeft)}</span>
            ${drillBtn}
          </div>`
        : '';

    return `
      <div class="quota-track ${primary ? 'is-primary' : 'is-secondary'}">
        <div class="quota-track-hover-zone" data-tip="${esc(tip)}" data-tip-anchor="1" aria-label="${esc(ariaLabel)}">
          <div class="quota-track-top">
            <div class="quota-track-kpi">
              ${pctHtml}
              <span class="quota-win-tag">${esc(s.windowType)}</span>
            </div>
            ${spendHtml}
          </div>
          <div class="quota-bar-track ${primary ? 'is-primary' : 'is-secondary'}">
            <div class="quota-bar-clip">
              <div class="${fillCls}" style="width:${m.solidWidth.toFixed(2)}%"></div>
              ${driftHtml}
            </div>
            ${paceTickHtml}
          </div>
        </div>
        ${footHtml}
      </div>
    `;
  }

  function buildQuotaDetailPopoverHtml(pool, pinned) {
    const qd = state.quotaData || {};
    const summaries = Array.isArray(qd.summaries) ? qd.summaries : [];
    const s7 =
      summaries.find(
        (s) => s.pool === pool && s.windowType === '7d' && (s.latestAnchor != null || s.hierarchical?.poolUsd != null)
      ) || null;
    const s5 =
      summaries.find(
        (s) => s.pool === pool && s.windowType === '5h' && (s.latestAnchor != null || s.hierarchical?.poolUsd != null)
      ) || null;
    if (!s7 && !s5) return '';

    const mode = state.config.quotaDisplayMode === 'used' ? 'used' : 'remaining';
    const modeLbl = mode === 'used' ? t('quota.used') : t('quota.remaining');
    const dotCls = pool === 'gemini' ? 'gemini' : 'p3';

    const renderSection = (s) => {
      const m = resolveTrackMetrics(s, mode);
      const secTitle = s.windowType === '7d' ? t('quota.popWin7d') : t('quota.popWin5h');
      const rows = [];

      // 1. Current effective %
      if (m.isIdle5h) {
        rows.push({
          k: t('quota.popRowCurrent'),
          v: `${modeLbl} ${m.pctDisplay} · ${t('quota.trackIdle5h')}`,
        });
      } else if (m.isColdStartNoAnchor) {
        rows.push({
          k: t('quota.popRowCurrent'),
          v: t('quotaEst.coldStartNoAnchor'),
          sub: t('quotaEst.coldStartBadge'),
        });
      } else if (m.noPct) {
        rows.push({
          k: t('quota.popRowCurrent'),
          v: m.isBootstrapRejected ? t('quota.statusCal') : t('quota.trackNewCycleNoRef'),
        });
      } else if (m.isResetIdle) {
        rows.push({
          k: t('quota.popRowCurrent'),
          v: `${modeLbl} ${m.pctDisplay}`,
          sub: s.officialResetAt
            ? t('quota.trackOfficialResetTip', { time: fmtTimeShort(s.officialResetAt) })
            : t('quota.trackResetIdle'),
        });
      } else {
        const tag = m.isNoAnchorInferred
          ? t('quota.popInferredNoAnchorTag')
          : m.usedPrevRef
            ? t('quota.popInferredPrevTag')
            : m.isEstimated
              ? t('quota.popProjectedTag')
              : t('quota.popDirectRead');
        rows.push({
          k: t('quota.popRowCurrent'),
          v: `${modeLbl} ${m.isEstimated ? '~' : ''}${m.pctDisplay}`,
          sub: tag,
          tone: m.healthCls === 'bad' ? 'bad' : m.healthCls === 'warn' ? 'warn' : '',
        });
      }

      // 2. Last Anchor + delta since anchor
      if (s.latestAnchor && !m.isExpired) {
        const capAt = num(s.latestAnchor.capturedAt ?? s.latestAnchor.captured_at, 0);
        const anchorVal = mode === 'used' ? 100 - m.anchorRem : m.anchorRem;
        const tailUsd = num(s.spendSinceLastUsd, 0);
        const deltaStr = tailUsd >= 0.005 ? ` · ${t('quota.popAfterAnchor', { usd: fmtUsd(tailUsd) })}` : '';
        rows.push({
          k: t('quota.popRowAnchor'),
          v: `${fmtPctDirect(anchorVal, m.step)} · ${fmtTimeShort(capAt)}`,
          sub: `${fmtRelTime(capAt)}${deltaStr}`,
        });
      }

      // 3. Cycle spend / estimated cap (+ CI)
      const capPart = m.estCapUsd != null ? ` / ~${fmtUsd(m.estCapUsd)}` : '';
      let ciSub = '';
      const ciLo = !m.isExpired ? s.estimation?.ciLowUsd : null;
      const ciHi = !m.isExpired ? s.estimation?.ciHighUsd : null;
      if (ciLo != null && Number.isFinite(Number(ciLo))) {
        ciSub =
          ciHi != null && Number.isFinite(Number(ciHi))
            ? `95% [${fmtUsd(ciLo)}, ${fmtUsd(ciHi)}]`
            : `95% [${fmtUsd(ciLo)}, ∞)`;
      }
      rows.push({
        k: t('quota.popRowSpendCap'),
        v: `${fmtUsd(m.cycleSpend)}${capPart}`,
        sub: ciSub,
      });

      // 4. Estimation source
      rows.push({
        k: t('quota.popRowSource'),
        v: resolveEstimationSourceLabel(s, m.usedPrevRef),
      });

      // 5. Pace & forecast (when active and evenUsePaceRatio available)
      if (!m.isExpired && s.evenUsePaceRatio != null && Number.isFinite(Number(s.evenUsePaceRatio))) {
        const pr = Number(s.evenUsePaceRatio);
        const pTone = pr > 1.3 ? 'bad' : pr > 1.05 ? 'warn' : 'ok';
        const pLbl = pr > 1.3 ? t('quota.paceFastBad') : pr > 1.05 ? t('quota.paceFastWarn') : t('quota.paceOk');
        let forecastSub = '';
        if (
          s.cycleWindowStart != null &&
          s.cycleResetAt != null &&
          m.effRem != null &&
          m.effRem > 0
        ) {
          const nowMs = Date.now();
          const elapsedMs = nowMs - Number(s.cycleWindowStart);
          const remMs = Number(s.cycleResetAt) - nowMs;
          const usedPct = 100 - m.effRem;
          if (elapsedMs > 0 && remMs > 0 && usedPct > 0.1) {
            const remBurn = (usedPct / elapsedMs) * remMs;
            if (remBurn < m.effRem) {
              const resetRem = Math.max(0, Math.round((m.effRem - remBurn) * 10) / 10);
              forecastSub = t('quota.popPaceResetRem', { pct: fmtPctDirect(resetRem, 0.1) });
            } else {
              const depMs = (m.effRem / usedPct) * elapsedMs;
              forecastSub = t('quota.popPaceDepleteIn', { time: fmtDurationCompact(depMs) });
            }
          }
        }
        rows.push({
          k: t('quota.popRowPace'),
          v: `${pr.toFixed(2)}× · ${pLbl}`,
          sub: forecastSub,
          tone: pTone,
        });
      }

      // 6. Conflict notice
      if (s.resetConflict) {
        rows.push({
          k: t('quota.popRowNote'),
          v: t('quota.resetConflictHint'),
          tone: 'warn',
        });
      }

      const hierBarHtml = s.hierarchical?.breakdown?.length
        ? `<div class="quota-pop-hier">${renderHierarchicalBreakdownBar(s.hierarchical, s.estimation?.legacyEstimate, { compact: false })}</div>`
        : '';

      const fullSpan = fmtCycleSpanShort(s);
      return `
        <div class="quota-pop-sec">
          <div class="quota-pop-sec-head">${esc(secTitle)}${fullSpan ? ` <span class="quota-pop-span num">${esc(fullSpan)}</span>` : ''}</div>
          <div class="quota-pop-rows">
            ${rows
              .map(
                (r) => `
                  <div class="quota-pop-row">
                    <span class="quota-pop-k">${esc(r.k)}</span>
                    <div class="quota-pop-v-wrap">
                      <span class="quota-pop-v num mono${r.tone ? ` ${r.tone}` : ''}">${esc(r.v)}</span>
                      ${r.sub ? `<span class="quota-pop-sub num mono">${esc(r.sub)}</span>` : ''}
                    </div>
                  </div>`
              )
              .join('')}
          </div>
          ${hierBarHtml}
        </div>
      `;
    };

    const coupling = s7?.coupling || s5?.coupling || null;
    let couplingHtml = '';
    if (s7 && s5 && (coupling?.ratio != null || coupling?.limitingWindow)) {
      let ratioText = '';
      if (coupling?.ratio != null) {
        const srcLbl =
          coupling.source === 'manual'
            ? t('quota.couplingSrcManual')
            : coupling.source === 'observed'
              ? t('quota.couplingSrcObs', { n: num(coupling.pairCount, 0) })
              : coupling.source === 'independent'
                ? t('quota.couplingSrcInd')
                : t('quota.couplingSrcNone');
        ratioText = t('quota.popCouplingSummary', {
          pct: (coupling.ratio * 100).toFixed(1),
          src: srcLbl,
        });
      }
      const boundText =
        coupling?.limitingWindow === '5h'
          ? t('quota.popBound5h')
          : coupling?.limitingWindow === '7d'
            ? t('quota.popBound7d')
            : '';
      if (ratioText || boundText) {
        couplingHtml = `
          <div class="quota-pop-coupling">
            <span class="quota-pop-k">${esc(t('quota.popRowCoupling'))}</span>
            <div class="quota-pop-v-wrap">
              ${ratioText ? `<span class="quota-pop-v num mono">${esc(ratioText)}</span>` : ''}
              ${boundText ? `<span class="quota-pop-sub">${esc(boundText)}</span>` : ''}
            </div>
          </div>
        `;
      }
    }

    return `
      <div class="quota-pop-head">
        <div class="quota-pop-title">
          <span class="quota-pool-dot ${dotCls}" aria-hidden="true"></span>
          <span>${esc(t('quota.popTitle', { pool: poolLabel(pool) }))}</span>
        </div>
        ${
          pinned
            ? `<button type="button" class="obs-pop-close" data-quota-pop-close="1" aria-label="${esc(t('quota.popClose'))}">×</button>`
            : ''
        }
      </div>
      ${s7 ? renderSection(s7) : ''}
      ${s5 ? renderSection(s5) : ''}
      ${couplingHtml}
      ${!pinned ? `<div class="obs-pop-foot">${esc(t('quota.popPinHint'))}</div>` : ''}
    `;
  }

  function renderQuotaCouplingRow(s7, s5) {
    const coupling = s7?.coupling || s5?.coupling || null;
    if (!s7) return '';
    const hasAnything = Boolean(
      (s5 && s5.latestAnchor != null) ||
      coupling?.ratio != null ||
      s7.estimation?.estimatedPoolUsd != null
    );
    if (!hasAnything) return '';

    const pool = s7.pool;
    const ratio = coupling?.ratio ?? null;
    const ratioPctStr = ratio != null ? (ratio * 100).toFixed(1) : '';
    const derivedUsd = coupling?.derived5hPoolUsd ?? null;
    const src = coupling?.source || 'none';
    const srcLabel =
      src === 'manual'
        ? t('quota.couplingSrcManual')
        : src === 'observed'
          ? t('quota.couplingSrcObs', { n: num(coupling?.pairCount, 0) })
          : src === 'independent'
            ? t('quota.couplingSrcInd')
            : t('quota.couplingSrcNone');
    const isEditing = state.quotaEditingRatioPool === pool;
    const ro = isReadOnlyMode();

    const editHtml = isEditing
      ? `
        <div class="quota-coupling-edit">
          <label for="qa-ratio-input-${esc(pool)}" style="color:var(--fg-muted)">${esc(t('quota.couplingInputLabel'))}</label>
          <input id="qa-ratio-input-${esc(pool)}" type="number" min="1" max="100" step="0.1" data-ratio-input="${esc(pool)}" value="${esc(state.quotaEditingRatioDraft)}">
          <button type="button" class="btn-sm primary" data-action="save-5h-ratio" data-pool="${esc(pool)}" ${ro ? 'disabled' : ''}>${esc(t('quota.editResetSave'))}</button>
          ${src === 'manual' ? `<button type="button" class="btn-sm" data-action="reset-5h-ratio" data-pool="${esc(pool)}" ${ro ? 'disabled' : ''}>${esc(t('quota.couplingResetAuto'))}</button>` : ''}
          <button type="button" class="btn-sm" data-action="cancel-5h-ratio">${esc(t('quota.editResetCancel'))}</button>
          ${state.quotaEditingRatioError ? `<span style="color:var(--bad);font-size:10px;width:100%">${esc(state.quotaEditingRatioError)}</span>` : ''}
        </div>
      `
      : '';

    const tipParts = [t('quota.couplingHelp')];
    if (ratio != null) {
      tipParts.push(
        `${t('quota.couplingVal', { pct: ratioPctStr })}${derivedUsd != null ? ` ${t('quota.couplingUsd', { usd: fmtUsd(derivedUsd) })}` : ''}`
      );
    }
    if (srcLabel) tipParts.push(srcLabel);
    const couplingTip = tipParts.join('\n');

    return `
      <span class="quota-coupling-inline num">
        <span class="quota-coupling-main" data-tip="${esc(couplingTip)}" data-tip-anchor="1">
          <span class="quota-coupling-lbl">5h/7d</span>
          ${
            ratio != null
              ? `<span class="quota-coupling-val num mono">${esc(ratioPctStr)}%</span>`
              : `<span class="muted-note">—</span>`
          }
        </span>
        <button type="button" class="icon-btn quota-coupling-edit-btn" data-action="edit-5h-ratio" data-pool="${esc(pool)}" data-ratio="${ratio != null ? ratio : ''}" title="${esc(t('quota.couplingEditBtn'))}" aria-label="${esc(t('quota.couplingEditBtn'))}" ${ro ? 'disabled' : ''}><svg class="icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.5 2.5l2 2-7.5 7.5-2.8.8.8-2.8 7.5-7.5z"/></svg></button>
      </span>
      ${editHtml}
    `;
  }

  function computeRecommendedAccounts(byAccount) {
    const geminiRemByAcc = new Map();
    const empty = { bestGeminiId: '', best3pId: '', geminiRemByAcc };
    if (!Array.isArray(byAccount) || byAccount.length < 2) return empty;

    const scorePool = (pool) => {
      const scored = [];
      for (const entry of byAccount) {
        const aid = entry?.account?.id;
        if (!aid) continue;
        const sums = Array.isArray(entry.summaries) ? entry.summaries : [];
        const s7 = sums.find((s) => s.pool === pool && s.windowType === '7d' && s.latestAnchor != null);
        const s5 = sums.find(
          (s) =>
            s.pool === pool &&
            s.windowType === '5h' &&
            (s.latestAnchor != null || s.projectedRemainingPct != null || s.cycleState === 'awaiting_activity')
        );
        if (!s7 && !s5) continue;

        let rem7 = null;
        if (s7) {
          if (s7.cycleExpired) {
            if (s7.cycleState === 'awaiting_activity') {
              rem7 = 100;
            } else if (s7.projectedRemainingPct != null) {
              rem7 = s7.projectedRemainingPct;
            } else {
              const prevCap = num(s7.previousCycleEstimation?.estimatedPoolUsd, 0);
              const spent = num(s7.cycleSpendUsd, 0);
              rem7 = prevCap > 0 && spent > 0 ? clamp(100 - (spent / prevCap) * 100, 0, 100) : null;
            }
          } else {
            const sup7 = Boolean(
              s7.hierarchical?.bootstrapRejected || s7.hierarchical?.cutoffSuppressed
            );
            rem7 = s7.projectedRemainingPct ?? (sup7 ? null : (s7.latestAnchor?.remainingPct ?? null));
          }
        }
        let rem5 = null;
        if (s5) {
          if (s5.cycleExpired) {
            rem5 = s5.cycleState === 'awaiting_activity' ? 100 : (s5.projectedRemainingPct ?? null);
          } else if (s5.cycleState === 'awaiting_activity') {
            rem5 = 100;
          } else {
            const sup5 = Boolean(
              s5.hierarchical?.bootstrapRejected || s5.hierarchical?.cutoffSuppressed
            );
            rem5 = s5.projectedRemainingPct ?? (sup5 ? null : (s5.latestAnchor?.remainingPct ?? null));
          }
        }
        if (pool === 'gemini' && rem7 != null) geminiRemByAcc.set(aid, num(rem7, 0));

        let score = null;
        if (rem7 != null && rem5 != null) {
          score = rem5 <= 10 ? Math.min(rem7, rem5 * 1.5) : 0.65 * rem7 + 0.35 * rem5;
        } else if (rem7 != null) {
          score = rem7;
        } else if (rem5 != null) {
          score = rem5 * 0.8;
        }
        if (score != null && Number.isFinite(score)) {
          const rawUsd = s7?.estimation?.impliedRemainingUsd;
          const hasUsd = rawUsd != null && Number.isFinite(Number(rawUsd)) && Number(rawUsd) > 0;
          scored.push({ aid, score, usd: hasUsd ? Number(rawUsd) : 0, hasUsd });
        }
      }
      if (scored.length < 2) return '';
      scored.sort((a, b) => b.score - a.score || b.usd - a.usd);
      if (scored[0].score < 20) return '';
      if (scored[0].score - scored[1].score < 3) {
        const canBreakByUsd =
          scored[0].hasUsd && scored[1].hasUsd && scored[0].usd >= scored[1].usd * 1.15;
        if (!canBreakByUsd) return '';
      }
      return scored[0].aid;
    };

    return {
      bestGeminiId: scorePool('gemini'),
      best3pId: scorePool('3p'),
      geminiRemByAcc,
    };
  }

  function renderQuotaEstimationDrawerBar() {
    const est = state.quotaEstimation?.data || state.quotaData?.estimationSettings || {
      mode: 'legacy',
      useHistory: true,
      useCrossWindow: true,
      useCrossAccount: false,
      useTierPriors: true,
    };
    const isHier = est.mode === 'hierarchical';
    const ro = isReadOnlyMode();
    const busy = Boolean(state.quotaEstimation?.saving);
    const layerDefs = [
      { key: 'useHistory', label: t('quotaEst.layerHistory') },
      { key: 'useCrossWindow', label: t('quotaEst.layerCrossWindow') },
      { key: 'useCrossAccount', label: t('quotaEst.layerCrossAccount'), note: t('quotaEst.layerCrossAccountNote') },
      { key: 'useTierPriors', label: t('quotaEst.layerTierPriors') },
    ];
    const checksHtml = isHier
      ? `<div class="quota-est-checks">
          ${layerDefs
            .map(
              (ld) => `
                <label class="quota-est-check">
                  <input type="checkbox" data-action="toggle-quota-est-layer" data-layer="${ld.key}" ${est[ld.key] ? 'checked' : ''} ${ro || busy ? 'disabled' : ''}>
                  <span class="quota-est-check-body">
                    <span class="quota-est-check-lbl">${esc(ld.label)}</span>
                    ${ld.note ? `<span class="quota-est-check-note">${esc(ld.note)}</span>` : ''}
                  </span>
                </label>`
            )
            .join('')}
        </div>`
      : '';

    return `
      <div class="quota-est-drawer-box" data-stop-card>
        <div class="quota-est-drawer-head">
          <div class="quota-est-drawer-left">
            <span class="quota-est-drawer-title">${esc(t('quotaEst.modeLabel'))}</span>
            ${helpTip(t('quotaEst.sectionHelp'))}
            <div class="seg seg-xs">
              <button type="button" class="${!isHier ? 'active' : ''}" data-action="set-quota-est-mode" data-mode="legacy" ${ro || busy ? 'disabled' : ''}>${esc(t('quotaEst.modeLegacy'))}</button>
              <button type="button" class="${isHier ? 'active' : ''}" data-action="set-quota-est-mode" data-mode="hierarchical" ${ro || busy ? 'disabled' : ''}>${esc(t('quotaEst.modeHier'))}</button>
            </div>
          </div>
          <button type="button" class="aq-link-btn" data-action="open-settings-quota-est">${esc(t('quotaEst.drawerSettingsBtn'))}</button>
        </div>
        ${checksHtml}
        ${state.quotaEstimation?.error ? `<div class="muted-note" style="color:var(--bad);font-size:10.5px">${esc(state.quotaEstimation.error)}</div>` : ''}
      </div>
    `;
  }

  function renderQuotaBudget(expanded) {
    const mode = state.config.quotaDisplayMode === 'used' ? 'used' : 'remaining';
    const modeToggle = `
      <div class="seg" data-stop-card>
        <button type="button" class="${mode === 'remaining' ? 'active' : ''}" data-action="set-quota-mode" data-mode="remaining">${esc(t('quota.remaining'))}</button>
        <button type="button" class="${mode === 'used' ? 'active' : ''}" data-action="set-quota-mode" data-mode="used">${esc(t('quota.used'))}</button>
      </div>
    `;
    if (state.quotaError) {
      return { badges: modeToggle, body: `<div class="banner error">${esc(state.quotaError)}</div>` };
    }

    const qd = state.quotaData || {};
    const summaries = Array.isArray(qd.summaries) ? qd.summaries : [];
    const anchors = Array.isArray(qd.anchors) ? qd.anchors : [];
    const isAllMulti =
      isMultiAccountActive() && state.accountId === 'all' && Array.isArray(qd.byAccount);

    let headerBadges = modeToggle;
    if (isMultiAccountActive() && state.accountId !== 'all') {
      const curAcc = getAccountById(state.accountId);
      headerBadges = `<span class="pill outline" style="display:inline-flex;align-items:center;gap:4px"><span class="acc-dot" style="background:${safeColor(curAcc?.color)}"></span><span class="truncate" style="max-width:96px">${esc(getAccountDisplayName(state.accountId))}</span></span>${modeToggle}`;
    }

    if (isAllMulti) {
      const cliAct = state.accountsState?.activeBySource?.cli;
      const deskAct = state.accountsState?.activeBySource?.desktop;
      const recInfo = computeRecommendedAccounts(qd.byAccount);

      const lastSwitchByAcc = new Map();
      for (const sw of state.accountsState?.switches || []) {
        const aid = sw?.accountId;
        const ts = num(sw?.effectiveFromMs, 0);
        if (aid && ts > (lastSwitchByAcc.get(aid) || 0)) {
          lastSwitchByAcc.set(aid, ts);
        }
      }

      const sortedByAccount = qd.byAccount
        .map((entry, idx) => {
          const aid = entry?.account?.id || '';
          const isActive = aid && (cliAct === aid || deskAct === aid) ? 1 : 0;
          const sums = Array.isArray(entry?.summaries) ? entry.summaries : [];
          let lastAnchorAt = 0;
          for (const s of sums) {
            const cap = num(s?.latestAnchor?.capturedAt ?? s?.latestAnchor?.captured_at, 0);
            if (cap > lastAnchorAt) lastAnchorAt = cap;
          }
          const recency = Math.max(lastSwitchByAcc.get(aid) || 0, lastAnchorAt);
          return { entry, idx, isActive, recency };
        })
        .sort((a, b) => b.isActive - a.isActive || b.recency - a.recency || a.idx - b.idx)
        .map((x) => x.entry);

      const fmtMiniUsd = (v) => {
        const n = num(v, 0);
        if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
        return fmtUsd(n);
      };

      const accCardsHtml = sortedByAccount
        .map((entry) => {
          const acc = entry.account || {};
          const accAllSums = Array.isArray(entry.summaries) ? entry.summaries : [];
          const poolPairs = ['gemini', '3p']
            .map((p) => ({
              pool: p,
              s7: accAllSums.find((s) => s.pool === p && s.windowType === '7d' && (s.latestAnchor != null || s.hierarchical?.poolUsd != null)) || null,
              s5: accAllSums.find((s) => s.pool === p && s.windowType === '5h' && (s.latestAnchor != null || s.hierarchical?.poolUsd != null)) || null,
            }))
            .filter((x) => x.s7 || x.s5);

          const isActiveAcc = cliAct === acc.id || deskAct === acc.id;
          const actTags = [];
          if (cliAct === acc.id && deskAct === acc.id) actTags.push('CLI+IDE');
          else {
            if (cliAct === acc.id) actTags.push('CLI');
            if (deskAct === acc.id) actTags.push('IDE');
          }
          const isBestG = recInfo.bestGeminiId === acc.id;
          const isBest3 = recInfo.best3pId === acc.id;
          const recBadgeHtml =
            isBestG && isBest3
              ? `<span class="pill xs ok">${esc(t('accounts.bestBothPill'))}</span>`
              : isBestG
                ? `<span class="pill xs ok">${esc(t('accounts.bestGeminiPill'))}</span>`
                : isBest3
                  ? `<span class="pill xs ok">${esc(t('accounts.best3pPill'))}</span>`
                  : '';

          const tracksHtml = poolPairs.length
            ? `<div class="quota-acc-tracks">${poolPairs
                .map(({ pool, s7, s5 }) => {
                  const prim = s7 || s5;
                  const pm = resolveTrackMetrics(prim, mode);
                  const dotCls = pool === 'gemini' ? 'gemini' : 'p3';
                  const shortPool = pool === 'gemini' ? 'Gemini' : t('quota.pool3p');
                  const winSuffix = prim.windowType === '5h' ? `<span class="quota-acc-win-tag">5h</span>` : '';

                  const pctToneCls =
                    pm.isIdle5h || pm.noPct
                      ? 'muted'
                      : pm.healthCls === 'bad'
                        ? 'bad'
                        : pm.healthCls === 'warn'
                          ? 'warn'
                          : '';
                  const pctHtml = pm.noPct
                    ? `<span class="quota-acc-pct muted">${esc(pm.isColdStartNoAnchor ? t('quotaEst.coldStartBadge') : pm.isBootstrapRejected ? t('quota.statusCal') : t('quota.statusNewCycle'))}</span>`
                    : `<span class="quota-acc-pct ${pctToneCls} num">${esc(pm.pctDisplay)}</span>`;

                  const spendHtml =
                    pm.estCapUsd != null
                      ? `<span class="quota-acc-spend num"><span class="quota-spend-used">${esc(fmtMiniUsd(pm.cycleSpend))}</span><span class="quota-spend-cap"> / ${esc(fmtMiniUsd(pm.estCapUsd))}</span></span>`
                      : !pm.isIdle5h && pm.cycleSpend > 0
                        ? `<span class="quota-acc-spend num"><span class="quota-spend-used">${esc(fmtMiniUsd(pm.cycleSpend))}</span></span>`
                        : '';

                  const hasDriftSeg = pm.driftWidth > 0;
                  const fillCls = `quota-bar-fill ${pm.healthCls}${hasDriftSeg ? ' has-drift' : ''}`;
                  const driftCls = `quota-bar-drift ${pm.healthCls}${pm.solidWidth <= 0.01 ? ' is-solo' : ''}`;
                  const driftHtml = hasDriftSeg
                    ? `<div class="${driftCls}" style="left:${pm.driftStart.toFixed(2)}%;width:${pm.driftWidth.toFixed(2)}%"></div>`
                    : '';
                  const paceTickHtml =
                    pm.paceTickPct != null
                      ? `<span class="quota-pace-tick" style="left:${pm.paceTickPct.toFixed(2)}%" aria-hidden="true"></span>`
                      : '';

                  const tipLines = [];
                  const baseTip = buildTrackHoverTip(prim, pm, mode);
                  if (baseTip) tipLines.push(baseTip);
                  if (s7 && s5) {
                    const m5 = resolveTrackMetrics(s5, mode);
                    const modeLbl = mode === 'used' ? t('quota.used') : t('quota.remaining');
                    const p5Str = m5.noPct
                      ? m5.isColdStartNoAnchor
                        ? t('quotaEst.coldStartBadge')
                        : m5.isBootstrapRejected
                          ? t('quota.statusCal')
                          : t('quota.statusNewCycle')
                      : `${modeLbl} ${m5.isNoAnchorInferred ? '~' : ''}${m5.pctDisplay}${m5.isNoAnchorInferred ? ` (${t('quota.popInferredNoAnchorTag')})` : ''}`;
                    const c5Str =
                      m5.estCapUsd != null
                        ? ` · ${fmtUsd(m5.cycleSpend)} / ~${fmtUsd(m5.estCapUsd)}`
                        : '';
                    tipLines.push(`5h · ${p5Str}${c5Str}`);
                    if (m5.isNoAnchorInferred) {
                      tipLines.push(t('quota.trackTipNoAnchor5h', { usd: fmtUsd(m5.cycleSpend) }));
                    }
                  }
                  const tipAttr = tipLines.length ? ` data-tip="${esc(tipLines.join('\n'))}" data-tip-anchor="1"` : '';
                  const resetStr = pm.isIdle5h
                    ? ''
                    : fmtResetEndShort(prim) ||
                      (pm.isExpired && prim.cycleState === 'awaiting_activity' ? t('quota.statusReset') : '');

                  return `
                    <div class="quota-acc-track"${tipAttr}>
                      <div class="quota-acc-track-row">
                        <div class="quota-acc-track-left">
                          <span class="quota-acc-pool-lbl">
                            <span class="quota-pool-dot ${dotCls}" aria-hidden="true"></span>
                            <span>${esc(shortPool)}</span>${winSuffix}
                          </span>
                          ${pctHtml}
                        </div>
                        ${spendHtml}
                      </div>
                      <div class="quota-bar-track is-mini">
                        <div class="quota-bar-clip">
                          <div class="${fillCls}" style="width:${pm.solidWidth.toFixed(2)}%"></div>
                          ${driftHtml}
                        </div>
                        ${paceTickHtml}
                      </div>
                      ${resetStr ? `<div class="quota-acc-reset num">${esc(resetStr)}</div>` : ''}
                    </div>
                  `;
                })
                .join('')}</div>`
            : `<div class="muted-note" style="font-size:11px">${esc(t('accounts.quotaNoAnchors'))}</div>`;

          return `
            <button type="button" class="quota-acc-card${isActiveAcc ? ' is-active' : ''}" data-action="select-account" data-account-id="${esc(acc.id)}" data-stop-card>
              <div class="quota-acc-card-head">
                <span class="quota-acc-card-name">
                  <span class="acc-dot" style="background:${safeColor(acc.color)}"></span>
                  <span class="truncate">${esc(acc.name || acc.id)}</span>
                </span>
                <span class="quota-acc-card-badges">
                  ${recBadgeHtml}
                  ${actTags.length ? `<span class="pill xs accent">${esc(actTags.join(' '))}</span>` : ''}
                </span>
              </div>
              ${tracksHtml}
            </button>
          `;
        })
        .join('');

      let html = `<div class="quota-acc-overview">${accCardsHtml}</div>`;
      if (expanded) {
        html += renderQuotaExpanded([], [], mode, { overviewOnly: true });
      }
      return { badges: headerBadges, body: html };
    }

    const poolEntries = ['gemini', '3p']
      .map((p) => {
        const s7 = summaries.find((s) => s.pool === p && s.windowType === '7d') || null;
        const s5 = summaries.find((s) => s.pool === p && s.windowType === '5h') || null;
        const has7 = Boolean(s7 && (s7.latestAnchor != null || s7.hierarchical?.poolUsd != null));
        const has5 = Boolean(s5 && (s5.latestAnchor != null || s5.hierarchical?.poolUsd != null));
        if (!has7 && !has5) return null;
        return {
          pool: p,
          prim: has7 ? s7 : s5,
          sub5h: has7 && has5 ? s5 : null,
        };
      })
      .filter(Boolean);

    let compactHtml = '';
    if (poolEntries.length > 0) {
      compactHtml = `<div class="quota-pool-grid">${poolEntries
        .map(({ pool, prim, sub5h }) => {
          const pm = resolveTrackMetrics(prim, mode);
          const sm = sub5h ? resolveTrackMetrics(sub5h, mode) : null;
          const dotCls = pool === 'gemini' ? 'gemini' : 'p3';

          let alertPillHtml = '';
          if (sub5h && sub5h.coupling?.limitingWindow === '5h' && sm && sm.effRem != null && sm.effRem <= 15) {
            alertPillHtml = `<span class="pill ${sm.effRem <= 5 ? 'bad' : 'warn'} quota-alert-pill">${esc(t('quota.alert5hBound'))}</span>`;
          } else if (prim.resetConflict || sub5h?.resetConflict) {
            alertPillHtml = `<span class="pill warn quota-alert-pill">${esc(t('quota.alertResetConflict'))}</span>`;
          } else if (
            prim.windowType === '7d' &&
            !prim.cycleExpired &&
            prim.evenUsePaceRatio != null &&
            Number(prim.evenUsePaceRatio) > 1.3
          ) {
            alertPillHtml = `<span class="pill bad quota-alert-pill">${esc(t('quota.alertOverpace'))}</span>`;
          } else if (prim.cycleExpired && pm.noPct) {
            alertPillHtml = `<span class="pill warn quota-alert-pill">${esc(t('quota.statusNewCycle'))}</span>`;
          }

          const coldStartPillHtml =
            prim.hierarchical?.isColdStartPriorOnly || (!prim.hierarchical && sub5h?.hierarchical?.isColdStartPriorOnly)
              ? `<span class="pill xs outline quota-cold-start-pill" data-tip="${esc(t('quotaEst.coldStartTip'))}" data-stop-card>${esc(t('quotaEst.coldStartBadge'))}</span>`
              : '';

          const isPinned = state.quotaPinnedPool === pool;
          const infoBtnHtml = `<button type="button" class="quota-info-btn${isPinned ? ' active' : ''}" data-quota-info-pool="${esc(pool)}" data-stop-card aria-label="${esc(t('quota.infoBtnTitle'))}" aria-haspopup="dialog" aria-expanded="${isPinned ? 'true' : 'false'}">
            <svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="6.5"/>
              <path d="M8 7.2v3.6M8 4.9v.1"/>
            </svg>
          </button>`;

          return `
            <div class="quota-pool-card">
              <div class="quota-pool-head">
                <div class="quota-pool-head-left">
                  <span class="quota-pool-dot ${dotCls}" aria-hidden="true"></span>
                  <span class="quota-pool-name">${esc(poolLabel(pool))}</span>
                </div>
                <div class="quota-pool-head-right">
                  ${coldStartPillHtml}
                  ${alertPillHtml}
                  ${infoBtnHtml}
                </div>
              </div>
              <div class="quota-tracks">
                ${renderQuotaTrack(prim, { primary: true, mode })}
                ${sub5h ? renderQuotaTrack(sub5h, { primary: false, mode }) : ''}
              </div>
            </div>
          `;
        })
        .join('')}</div>`;
    } else {
      compactHtml = `<div class="muted-note">${esc(t('quota.emptyDesc'))}</div>`;
    }

    let html = compactHtml;
    if (expanded) {
      html += renderQuotaExpanded(summaries, anchors, mode, { overviewOnly: false });
    }

    return { badges: headerBadges, body: html };
  }

  function renderQuotaExpanded(summaries, anchors, mode, { overviewOnly = false } = {}) {
    const f = state.quotaForm;
    const multi = isMultiAccountActive();
    const formAccountId = multi ? (f.accountId || getDefaultQuotaFormAccountId()) : 'default';
    if (multi && !f.accountId) f.accountId = formAccountId;
    const baseCapturedAt = getFormCapturedAtMs(f);
    const parsedReset = parseResetInput(f.resetInput, baseCapturedAt, f.windowType);
    const inheritableResetAt = getInheritableResetAt(f.pool, f.windowType, formAccountId);
    const resetEmptyHint = inheritableResetAt
      ? t('quota.resetInheritHint', { time: fmtResetClock(inheritableResetAt) })
      : t('quota.resetHint');

    const formAccountFieldHtml = multi
      ? `<div class="field full">
           <label>${esc(t('accounts.quotaFormAccount'))}</label>
           <div class="acc-target-picker" role="radiogroup" aria-label="${esc(t('accounts.quotaFormAccount'))}">
             ${(state.accountsState?.accounts || [])
               .map((a) => {
                 const selected = formAccountId === a.id;
                 const checkSvg = selected
                   ? '<svg class="icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>'
                   : '';
                 return `<button type="button" class="acc-target-chip ${selected ? 'active' : ''}" role="radio" aria-checked="${selected}" data-action="set-qa-account" data-account-id="${esc(a.id)}">
                   <span class="acc-dot" style="background:${safeColor(a.color)}${a.archivedAt != null ? ';opacity:0.55' : ''}"></span>
                   <span class="truncate">${esc(a.name)}${a.archivedAt != null ? ` (${esc(t('accounts.archivedTag'))})` : ''}</span>
                   ${checkSvg}
                 </button>`;
               })
               .join('')}
           </div>
         </div>`
      : '';

    const nearWarn = state.quotaNearSwitchWarn;
    const nearWarnHtml = nearWarn
      ? `<div class="banner warn" style="margin:0;display:flex;align-items:center;justify-content:space-between;gap:8px">
           <span>${esc(
             t('accounts.quotaNearSwitchWarn', {
               acc: getAccountDisplayName(nearWarn.switchAccountId),
               time: fmtTimeShort(nearWarn.effectiveFromMs),
               min: Math.max(0, Math.round(Math.abs(num(nearWarn.deltaMs, 0)) / 60000)),
               logged: getAccountDisplayName(nearWarn.loggedAccountId)
             })
           )}</span>
           <button type="button" class="btn-sm" data-action="dismiss-quota-near-warn">${esc(t('update.ackBtn'))}</button>
         </div>`
      : '';

    const isFormOpen =
      state.quotaFormOpen !== null
        ? Boolean(state.quotaFormOpen)
        : !overviewOnly && anchors.length === 0;

    const formSectionHtml = isFormOpen
      ? `<form id="quota-anchor-form" class="quota-form">
           <div class="quota-form-head">
             <h3 class="form-title">${esc(t('quota.formTitle'))}</h3>
             <button type="button" class="btn-sm" data-action="toggle-quota-form" data-open="0">${esc(t('accounts.collapseBtn'))}</button>
           </div>
           <div class="form-grid">
             ${formAccountFieldHtml}
             <div class="quota-pool-win-row">
               <div class="field">
                 <label>${esc(t('quota.poolLabel'))}</label>
                 <div class="seg seg-full">
                   <button type="button" class="${f.pool === 'gemini' ? 'active' : ''}" data-action="set-qa-pool" data-pool="gemini">Gemini</button>
                   <button type="button" class="${f.pool === '3p' ? 'active' : ''}" data-action="set-qa-pool" data-pool="3p" title="${esc(poolLabel('3p'))}">${esc(t('quota.pool3p'))}</button>
                 </div>
               </div>
               <div class="field">
                 <label>${esc(t('quota.windowLabel'))}</label>
                 <div class="seg seg-full">
                   <button type="button" class="${f.windowType === '7d' ? 'active' : ''}" data-action="set-qa-window" data-window="7d">${esc(t('quota.win7d'))}</button>
                   <button type="button" class="${f.windowType === '5h' ? 'active' : ''}" data-action="set-qa-window" data-window="5h">${esc(t('quota.win5h'))}</button>
                 </div>
               </div>
             </div>
             <div class="field full">
               <label for="qa-pct">${esc(t('quota.pctLabel'))}</label>
               <input id="qa-pct" name="remainingPct" type="number" step="0.01" min="0" max="100" placeholder="${esc(t('quota.pctPlaceholder'))}" value="${esc(f.remainingPct)}" required>
               <span class="field-hint">${esc(t('quota.pctHint'))}</span>
             </div>
             <div class="field">
               <label for="qa-reset">${esc(t('quota.resetLabel'))}</label>
               <input id="qa-reset" name="resetInput" type="text" placeholder="${esc(t('quota.resetPlaceholder'))}" value="${esc(f.resetInput)}">
               ${
                 f.resetInput
                   ? `<span class="field-hint" style="color:${parsedReset.ok ? 'var(--ok)' : 'var(--bad)'}">${esc(parsedReset.preview)}</span>`
                   : `<span class="field-hint">${esc(resetEmptyHint)}</span>`
               }
             </div>
             <div class="field">
               <label>${esc(t('quota.captureTimeLabel'))}</label>
               <div class="quick-chips">
                 <button type="button" class="quick-chip ${f.captureOffsetMin === 0 ? 'active' : ''}" data-action="set-qa-offset" data-offset="0">${esc(t('quota.now'))}</button>
                 <button type="button" class="quick-chip ${f.captureOffsetMin === -5 ? 'active' : ''}" data-action="set-qa-offset" data-offset="-5">-5m</button>
                 <button type="button" class="quick-chip ${f.captureOffsetMin === -15 ? 'active' : ''}" data-action="set-qa-offset" data-offset="-15">-15m</button>
                 <button type="button" class="quick-chip ${f.captureOffsetMin === 'custom' ? 'active' : ''}" data-action="set-qa-offset" data-offset="custom">${esc(t('quota.custom'))}</button>
               </div>
               ${
                 f.captureOffsetMin === 'custom'
                   ? `<input id="qa-custom-time" type="datetime-local" value="${esc(f.customCaptureAt)}" style="margin-top:4px">`
                   : ''
               }
             </div>
             <div class="field full">
               <label for="qa-note">${esc(t('quota.noteLabel'))}</label>
               <input id="qa-note" name="note" type="text" placeholder="${esc(t('quota.notePlaceholder'))}" value="${esc(f.note)}">
             </div>
           </div>
           ${f.error ? `<div class="banner error" style="margin:0">${esc(f.error)}</div>` : ''}
           <div style="display:flex;justify-content:flex-end;gap:8px">
             <button type="submit" class="btn-sm primary" ${f.submitting || isReadOnlyMode() ? 'disabled' : ''}>${esc(f.submitting ? t('quota.submitting') : t('quota.submitBtn'))}</button>
           </div>
         </form>`
      : `<button type="button" class="acc-add-toggle" data-action="toggle-quota-form" data-open="1" ${isReadOnlyMode() ? 'disabled' : ''}>+ ${esc(t('quota.formTitle'))}</button>`;

    const aqBarHtml = renderQuotaAutoBar();

    let expHtml = `
      <div class="card-expanded">
        ${overviewOnly ? `<div class="muted-note" style="font-size:11px;line-height:1.45">${esc(t('accounts.quotaAllHint'))}</div>` : ''}
        ${aqBarHtml}
        ${formSectionHtml}
        ${nearWarnHtml}
    `;

    if (overviewOnly) {
      expHtml += '</div>';
      return expHtml;
    }

    const hasEstData = (s) =>
      Boolean(
        s &&
          ((s.estimation && s.estimation.status !== 'no_data') ||
            (s.cycleExpired &&
              (s.previousCycleEstimation != null || s.cycleSpendUsd > 0 || s.latestAnchor != null)))
      );
    const estEntries = ['gemini', '3p']
      .map((p) => {
        const s7 = summaries.find((s) => s.pool === p && s.windowType === '7d') || null;
        const s5 = summaries.find((s) => s.pool === p && s.windowType === '5h') || null;
        if (hasEstData(s7)) return { s: s7, s7, s5 };
        if (hasEstData(s5)) return { s: s5, s7, s5 };
        return null;
      })
      .filter(Boolean);

    if (estEntries.length > 0) {
      expHtml += estEntries
        .map(({ s, s7, s5 }) => {
          const couplingHtml = s.windowType === '7d' ? renderQuotaCouplingRow(s7, s5) : '';

          if (s.cycleExpired) {
            const prevRef = s.previousCycleEstimation;
            const prevRefHtml =
              prevRef?.estimatedPoolUsd != null
                ? `<div class="quota-ref-note num">${esc(
                    t('quota.prevCycleRef', { usd: fmtUsd(prevRef.estimatedPoolUsd) })
                  )}${
                    prevRef.cycleWindowStart != null && prevRef.cycleResetAt != null
                      ? ` (${fmtTimeShort(prevRef.cycleWindowStart)} → ${fmtTimeShort(prevRef.cycleResetAt)})`
                      : ''
                  }</div>`
                : `<div class="muted-note" style="font-size:11px">${esc(t('quota.calNextHint'))}</div>`;
            return `
              <div class="est-card">
                <div class="est-head">
                  <div class="est-head-left">
                    <span style="font-weight:600;font-size:12px">${esc(t('quota.impliedTitle', { pool: poolLabel(s.pool), wt: s.windowType }))}</span>
                  </div>
                  <span class="pill warn">${esc(t('quota.statusNewCycle'))}</span>
                </div>
                ${prevRefHtml}
                ${couplingHtml ? `<div class="quota-meta-inline-row num"><span></span>${couplingHtml}</div>` : ''}
              </div>
            `;
          }

          const e = s.estimation;
          const cal = e.calibration || null;
          const activeSubset = cal?.activeSubset || 'base';
          const subsets = cal?.subsets || {};
          const activeSubObj = subsets[activeSubset] || subsets.base || null;
          const activeFactors = cal?.activeFactors || subsetKeyToFactors(activeSubset);
          const statusMap = {
            ok: { cls: 'ok', text: t('quota.statusOk') },
            low_confidence: { cls: 'warn', text: t('quota.statusLow') },
            calibrating: { cls: 'outline', text: t('quota.statusCal') }
          };
          const st = statusMap[e.status] || { cls: 'outline', text: e.status };
          const deltaPct = num(e.totalDeltaPct, 0);
          const mix = Array.isArray(e.modelMix) ? e.modelMix : [];
          const isBoot = Boolean(e.originBootstrap);

          const calibBadgeHtml = isBoot
            ? `
              <span class="pill accent">${esc(t('quota.originBootBadge'))}</span>
              ${helpTip(t('quota.originBootHint'))}
            `
            : cal
              ? `
                <span class="pill ${activeSubset !== 'base' ? 'accent' : 'outline'}">${esc(calibSubsetLabel(activeSubset))}</span>
                ${helpTip(t('quota.calibBadgeHelp'))}
              `
              : '';

          const conflictBadgeHtml = s.resetConflict
            ? `<span class="pill warn" title="${esc(t('quota.resetConflictHint'))}">${esc(t('quota.resetConflictBadge'))}</span>`
            : '';

          const hierData = e.hierarchical || s.hierarchical || null;
          const coldStartBadgeHtml = hierData?.isColdStartPriorOnly
            ? `<span class="pill outline quota-cold-start-pill" data-tip="${esc(t('quotaEst.coldStartTip'))}">${esc(t('quotaEst.coldStartBadge'))}</span>`
            : '';
          const mismatchBadgeHtml = hierData?.pricingMismatch
            ? `<span class="pill warn" data-tip="${esc(t('quotaEst.priorsMismatchTip', { priorVer: state.quotaPriors?.data?.pricingVersion || '—', curVer: state.quotaPriors?.data?.currentPricingVersion || '—' }))}">${esc(t('quotaEst.priorsMismatchBadge'))}</span>`
            : '';
          const hierCardBarHtml = hierData?.breakdown?.length
            ? renderHierarchicalBreakdownBar(hierData, e.legacyEstimate, { compact: false })
            : '';

          const weightStripHtml =
            !isBoot && cal && activeSubset !== 'base' && activeSubObj ? renderCalibWeightStrip(activeSubObj) : '';
          const calibLabHtml = !isBoot && cal ? buildCalibrationLabHtml(s, cal) : '';

          const ciText =
            e.ciLowUsd != null && e.ciHighUsd != null
              ? `95% CI [${fmtUsd(e.ciLowUsd)}, ${fmtUsd(e.ciHighUsd)}]`
              : e.ciLowUsd != null
                ? `95% CI ${t('quota.ciOpenHigh', { low: fmtUsd(e.ciLowUsd) })}`
                : '';

          const refNoteText =
            !isBoot && e.cycleOriginRefPoolUsd != null
              ? t('quota.cycleOriginRef', { usd: fmtUsd(e.cycleOriginRefPoolUsd) })
              : '';
          const metaInlineRowHtml =
            refNoteText || couplingHtml
              ? `<div class="quota-meta-inline-row num">
                   ${refNoteText ? `<span class="quota-ref-note">${esc(refNoteText)}</span>` : '<span></span>'}
                   ${couplingHtml}
                 </div>`
              : '';

          const deltaLineText = isBoot
            ? t('quota.effDeltaShort', { du: deltaPct.toFixed(2), seg: num(e.segmentsUsed) })
            : t('quota.effDelta', { du: deltaPct.toFixed(2), seg: num(e.segmentsUsed), usd: fmtUsd(e.windowSpendUsd) });

          return `
            <div class="est-card">
              <div class="est-head">
                <div class="est-head-left">
                  <span style="font-weight:600;font-size:12px">${esc(t('quota.impliedTitle', { pool: poolLabel(s.pool), wt: s.windowType }))}</span>
                  ${calibBadgeHtml}
                  ${coldStartBadgeHtml}
                  ${mismatchBadgeHtml}
                  ${conflictBadgeHtml}
                </div>
                <span class="pill ${st.cls}">${esc(st.text)}</span>
              </div>
              ${
                e.status === 'calibrating'
                  ? `
                    ${
                      e.estimatedPoolUsd != null
                        ? `<div class="est-total num" style="opacity:0.78">~${fmtUsd(e.estimatedPoolUsd)} <span class="muted-note" style="font-size:11px;font-weight:400">(${esc(st.text)})</span></div>`
                        : ''
                    }
                    <div class="est-stat-row num">
                      <span class="est-stat-chip">${esc(t('quota.calObservedDelta', { du: deltaPct.toFixed(2) }))}</span>
                      <span class="est-stat-chip">${esc(t('quota.calSegCount', { seg: num(e.segmentsUsed) }))}</span>
                    </div>
                    <div class="muted-note" style="font-size:11px;line-height:1.4">${esc(t('quota.calNextHint'))}</div>
                  `
                  : `
                    <div class="est-total num">~${fmtUsd(e.estimatedPoolUsd)} <span class="muted-note" style="font-size:11px;font-weight:400">${esc(ciText)}${!isBoot && activeSubset !== 'base' ? ` · ${esc(t('quota.mixEqHint'))}` : ''}</span></div>
                    ${
                      s.latestAnchor != null || num(e.segmentsUsed) > 0
                        ? `<div class="chart-caption-row num">
                            <span>${esc(deltaLineText)}</span>
                            <span>${esc(t('quota.impliedRem', { usd: e.impliedRemainingUsd != null ? fmtUsd(e.impliedRemainingUsd) : '—' }))}</span>
                          </div>`
                        : ''
                    }
                  `
              }
              ${metaInlineRowHtml}
              ${weightStripHtml}
              ${
                e.mixedModelWarning && !activeFactors.M
                  ? `<div class="banner warn" style="padding:6px 8px">${esc(t('quota.mixedWarn'))}</div>`
                  : ''
              }
              ${calibLabHtml}
            </div>
          `;
        })
        .join('');
    }

    // Bottom anchor history with window filter (all | 7d | 5h) and 5h history cap.
    const anchorById = new Map();
    for (const a of anchors) {
      if (a.id != null) anchorById.set(a.id, a);
    }

    const winFilter = ['all', '7d', '5h'].includes(state.quotaAnchorWinFilter) ? state.quotaAnchorWinFilter : 'all';
    const hasAny5hAnchors = anchors.some((a) => (a.windowType ?? a.window_type) === '5h');
    const poolOrder = ['gemini', '3p'];
    const currentGroups = [];
    const shownAnchorIds = new Set();
    const older7dGroups = [];
    const other5hGroups = [];

    for (const p of poolOrder) {
      const s7 = summaries.find((s) => s.pool === p && s.windowType === '7d');
      const s5 = summaries.find((s) => s.pool === p && s.windowType === '5h');

      const hasAny7d = Boolean(s7 && s7.latestAnchor != null);
      if (hasAny7d && winFilter !== '5h') {
        const curRows = Array.isArray(s7.currentCycleAnchors) ? s7.currentCycleAnchors : [];
        for (const a of curRows) {
          if (a.id != null) shownAnchorIds.add(a.id);
        }
        currentGroups.push({
          pool: p,
          windowType: '7d',
          summary: s7,
          anchors: curRows,
        });

        const histCycles = (Array.isArray(s7.cycles) ? s7.cycles : []).filter(
          (c) => !c.isCurrent && Array.isArray(c.anchorIds) && c.anchorIds.length > 0
        );
        if (histCycles.length > 0) {
          for (const c of histCycles) {
            const rows = c.anchorIds.map((id) => anchorById.get(id)).filter(Boolean);
            if (rows.length > 0) {
              older7dGroups.push({ pool: p, windowType: '7d', cycle: c, anchors: rows });
            }
          }
        } else if (Array.isArray(s7.olderCycleAnchors) && s7.olderCycleAnchors.length > 0) {
          older7dGroups.push({ pool: p, windowType: '7d', cycle: null, anchors: s7.olderCycleAnchors });
        }
      }

      if (s5 && s5.latestAnchor != null && winFilter !== '7d') {
        const cur5Rows = Array.isArray(s5.currentCycleAnchors) ? s5.currentCycleAnchors : [];
        if (winFilter === '5h' || !hasAny7d || cur5Rows.length > 0) {
          for (const a of cur5Rows) {
            if (a.id != null) shownAnchorIds.add(a.id);
          }
          currentGroups.push({
            pool: p,
            windowType: '5h',
            summary: s5,
            anchors: cur5Rows,
          });
        }
        const cycles5 = Array.isArray(s5.cycles) ? s5.cycles : [];
        for (const c of cycles5) {
          const rows = (c.anchorIds || [])
            .map((id) => anchorById.get(id))
            .filter((a) => a && !shownAnchorIds.has(a.id));
          if (rows.length > 0) {
            other5hGroups.push({ pool: p, windowType: '5h', cycle: c, anchors: rows });
          }
        }
      }
    }

    const MAX_VISIBLE_5H_OLDER = 6;
    const visible5hOlder = state.quotaShowAll5hOlder
      ? other5hGroups
      : other5hGroups.slice(0, MAX_VISIBLE_5H_OLDER);
    const hidden5hCount = Math.max(0, other5hGroups.length - visible5hOlder.length);

    const totalCurrentAnchors = currentGroups.reduce((acc, g) => acc + g.anchors.length, 0);
    const totalOlderAnchors =
      older7dGroups.reduce((acc, g) => acc + g.anchors.length, 0) +
      other5hGroups.reduce((acc, g) => acc + g.anchors.length, 0);

    if (currentGroups.length > 0 || totalOlderAnchors > 0 || hasAny5hAnchors) {
      const currentHtml = currentGroups
        .map((g) => {
          const s = g.summary;
          const missingReset = s.cycleWindowStart == null || s.cycleResetAt == null;

          let bodyHtml = '';
          if (g.anchors.length > 0) {
            bodyHtml = `<div class="anchor-history">${renderAnchorRows(g.anchors, mode)}</div>`;
          } else if (s.cycleExpired) {
            const msg =
              s.cycleState === 'awaiting_activity'
                ? t('quota.poolCycleEmptyIdle')
                : t('quota.poolCycleEmptyNew', { usd: fmtUsd(s.cycleSpendUsd) });
            bodyHtml = `<div class="muted-note" style="font-size:11px;padding:4px 2px">${esc(msg)}</div>`;
          } else {
            bodyHtml = `<div class="muted-note" style="font-size:11px;padding:4px 2px">${esc(t('quota.noCurrentAnchors'))}</div>`;
          }

          return `
            <div class="quota-cycle-group">
              <div class="quota-cycle-group-head">
                <span class="pill accent">${esc(poolLabel(g.pool))} · ${esc(g.windowType)}</span>
                ${missingReset ? `<span class="muted-note" style="font-size:10px">${esc(t('quota.poolCycleNoReset'))}</span>` : ''}
              </div>
              ${bodyHtml}
            </div>
          `;
        })
        .join('');

      function renderFoldedCycleGroups(groups) {
        return groups
          .map((g) => {
            const c = g.cycle;
            const spanStr =
              c && c.startMs != null && c.endMs != null
                ? `${fmtTimeShort(c.startMs)} → ${fmtTimeShort(c.endMs)}`
                : '';
            const grpDrill = c ? renderCycleDrillBtn(c.startMs, c.endMs) : '';
            const metaParts = [];
            if (c?.spendUsd > 0) metaParts.push(t('quota.cycleGroupMeta', { usd: fmtUsd(c.spendUsd) }));
            if (c?.estimationBrief?.estimatedPoolUsd != null) {
              metaParts.push(t('quota.cycleGroupEst', { usd: fmtUsd(c.estimationBrief.estimatedPoolUsd) }));
            }
            return `
              <div class="quota-cycle-group older">
                <div class="quota-cycle-group-head">
                  <span class="pill outline">${esc(poolLabel(g.pool))} · ${esc(g.windowType)}</span>
                  ${spanStr ? `<span class="quota-cycle-span num mono">${esc(spanStr)}</span>` : ''}
                  ${
                    metaParts.length || grpDrill
                      ? `<span style="margin-left:auto;display:inline-flex;align-items:center;gap:6px">${
                          metaParts.length
                            ? `<span class="muted-note num" style="font-size:10px">${esc(metaParts.join(' · '))}</span>`
                            : ''
                        }${grpDrill}</span>`
                      : ''
                  }
                </div>
                <div class="anchor-history">${renderAnchorRows(g.anchors, mode)}</div>
              </div>
            `;
          })
          .join('');
      }

      const winFilterHtml = hasAny5hAnchors
        ? `
          <div class="seg" role="group">
            <button type="button" class="${winFilter === 'all' ? 'active' : ''}" data-action="set-quota-win-filter" data-win="all">${esc(t('quota.histFilterAll'))}</button>
            <button type="button" class="${winFilter === '7d' ? 'active' : ''}" data-action="set-quota-win-filter" data-win="7d">7d</button>
            <button type="button" class="${winFilter === '5h' ? 'active' : ''}" data-action="set-quota-win-filter" data-win="5h">5h</button>
          </div>
        `
        : '';

      expHtml += `
        <div style="display:flex;flex-direction:column;gap:6px">
          <div class="quota-hist-head-row">
            <button type="button" class="acc-switches-toggle quota-current-toggle ${state.quotaCurrentOpen ? 'open' : ''}" data-action="toggle-current-anchors" aria-expanded="${state.quotaCurrentOpen}">
              <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
              <span>${esc(t('quota.currentHistoryTitle', { n: totalCurrentAnchors }))}</span>
            </button>
          </div>
          ${
            state.quotaCurrentOpen
              ? `
                ${winFilterHtml ? `<div class="quota-hist-filter-row">${winFilterHtml}</div>` : ''}
                ${
                  currentGroups.length > 0
                    ? currentHtml
                    : `<div class="muted-note" style="font-size:11px">${esc(t('quota.noCurrentAnchors'))}</div>`
                }
              `
              : ''
          }
          ${
            totalOlderAnchors > 0
              ? `
                <button type="button" class="older-cycles-btn older-anchors-toggle ${state.quotaOlderOpen ? 'open' : ''}" data-action="toggle-older-anchors" aria-expanded="${state.quotaOlderOpen}">
                  <span>${esc(state.quotaOlderOpen ? t('quota.hideOlderCycles', { m: totalOlderAnchors }) : t('quota.showOlderCycles', { m: totalOlderAnchors }))}</span>
                  <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
                </button>
                ${
                  state.quotaOlderOpen
                    ? `
                      <div class="older-cycles-body is-scrollable">
                        ${
                          older7dGroups.length > 0
                            ? `<div class="older-section-label">${esc(t('quota.olderGroup7d'))}</div>${renderFoldedCycleGroups(older7dGroups)}`
                            : ''
                        }
                        ${
                          visible5hOlder.length > 0
                            ? `<div class="older-section-label">${esc(t('quota.olderGroup5h'))}</div>${renderFoldedCycleGroups(visible5hOlder)}${
                                hidden5hCount > 0
                                  ? `<button type="button" class="older-cycles-btn" data-action="toggle-all-5h-older">${esc(t('quota.showAll5hOlder', { n: hidden5hCount }))}</button>`
                                  : ''
                              }`
                            : ''
                        }
                      </div>
                    `
                    : ''
                }
              `
              : ''
          }
        </div>
      `;
    }

    expHtml += '</div>';
    return expHtml;
  }

  function renderAnchorRows(list, mode) {
    return list
      .map((a) => {
        const pool = a.pool;
        const wt = a.windowType ?? a.window_type;
        const rem = num(a.remainingPct ?? a.remaining_pct, 0);
        const step = num(a.precisionStep ?? a.precision_step, 1);
        const cap = num(a.capturedAt ?? a.captured_at, 0);
        const explicitReset = a.resetAt ?? a.reset_at;
        const effReset = a.effectiveResetAt ?? explicitReset;
        const isInherited = explicitReset == null && effReset != null;
        const shown = mode === 'used' ? 100 - rem : rem;
        const isEditing = state.quotaEditingAnchorId === a.id;

        const resetStr = effReset
          ? `${t('quota.resetAt', { time: fmtTimeShort(effReset) })}${isInherited ? ` (${t('quota.resetInheritedTag')})` : ''}`
          : '';

        const editInlineHtml = isEditing
          ? (() => {
              const trimmedDraft = String(state.quotaEditingResetInput || '').trim();
              const unchanged = trimmedDraft === state.quotaEditingOriginalText;
              const p = parseResetInput(trimmedDraft, cap, wt);
              const canSave = !state.quotaEditingSaving && Boolean(trimmedDraft) && !unchanged && p.ok;
              const placeholderText = effReset
                ? fmtTimeShort(effReset)
                : t('quota.editResetPlaceholder');
              return `
                <div class="anchor-edit-inline">
                  <div class="anchor-edit-row">
                    <input type="text" data-edit-reset-input="1" data-id="${esc(a.id)}" placeholder="${esc(placeholderText)}" value="${esc(state.quotaEditingResetInput)}" />
                    <button type="button" class="btn-sm primary" data-action="save-anchor-reset" data-id="${esc(a.id)}" ${canSave ? '' : 'disabled'}>${esc(t('quota.editResetSave'))}</button>
                    ${explicitReset != null ? `<button type="button" class="btn-sm" data-action="clear-anchor-reset" data-id="${esc(a.id)}" ${state.quotaEditingSaving ? 'disabled' : ''}>${esc(t('quota.editResetClear'))}</button>` : ''}
                    <button type="button" class="btn-sm" data-action="cancel-anchor-reset" ${state.quotaEditingSaving ? 'disabled' : ''}>${esc(t('quota.editResetCancel'))}</button>
                  </div>
                  ${
                    state.quotaEditingError
                      ? `<div class="field-hint" style="color:var(--bad)">${esc(state.quotaEditingError)}</div>`
                      : trimmedDraft
                        ? `<div class="field-hint" style="color:${p.ok ? 'var(--ok)' : 'var(--bad)'}">${esc(p.preview)}</div>`
                        : ''
                  }
                </div>
              `;
            })()
          : '';

        const timeParts = [fmtTimeShort(cap)];
        if (resetStr) timeParts.push(resetStr);

        return `
          <div class="anchor-row-wrap">
            <div class="anchor-row">
              <div class="anchor-info">
                <div class="anchor-top num">
                  <strong class="mono">${esc(mode === 'used' ? t('quota.used') : t('quota.remaining'))} ${fmtPctDirect(shown, step)}</strong>
                  <span class="muted-note mono" style="font-size:10px" title="${esc(t('quota.precision', { step }))}">±${step}%</span>
                  ${a.anchorSource && a.anchorSource !== 'manual' ? `<span class="anchor-src-tag" title="${esc(t('autoQuota.badgeAutoTitle'))}">${esc(t('autoQuota.badgeAuto'))}</span>` : ''}
                  ${a.isRemoteOrigin && a.originDisplayName ? `<span class="anchor-src-tag" title="Synced from ${esc(a.originDisplayName)}">via ${esc(a.originDisplayName)}</span>` : ''}
                  <span class="muted-note mono anchor-times">${esc(timeParts.join(' · '))}</span>
                </div>
                ${a.note ? `<div class="muted-note truncate" style="font-size:10.5px">${esc(a.note)}</div>` : ''}
              </div>
              <div class="anchor-actions">
                <button type="button" class="anchor-icon-btn" data-action="edit-anchor-reset" data-id="${esc(a.id)}" title="${esc(t('quota.editResetBtn'))}" aria-label="${esc(t('quota.editResetBtn'))}" ${isReadOnlyMode() ? 'disabled' : ''}>
                  <svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M11.3 2.5a1.5 1.5 0 0 1 2.2 2.2L6 12.2 2.8 13l.8-3.2 7.7-7.3z"/></svg>
                </button>
                <button type="button" class="anchor-icon-btn danger" data-action="delete-anchor" data-id="${esc(a.id)}" title="${esc(t('common.delete'))}" aria-label="${esc(t('common.delete'))}" ${isReadOnlyMode() ? 'disabled' : ''}>
                  <svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.2 4.5V3.3c0-.4.3-.8.8-.8h2c.5 0 .8.4.8.8v1.2M4.5 4.5l.6 8.2c0 .5.4.8.9.8h4c.5 0 .9-.3.9-.8l.6-8.2"/></svg>
                </button>
              </div>
            </div>
            ${editInlineHtml}
          </div>
        `;
      })
      .join('');
  }

  function formatPromoLabel(label) {
    const raw = String(label || '').trim();
    if (!raw) return '';
    const m = raw.match(/^(\d+)%\s+intro\s+through\s+(\d{4}-\d{2}-\d{2})$/i);
    if (m) {
      return t('quota.promoIntro', { pct: m[1], date: m[2] });
    }
    return raw;
  }

  function formatCalibReason(code, params, fallback = '') {
    const p = params && typeof params === 'object' ? params : {};
    const subLabel = p.subset ? calibSubsetShort(p.subset) : '';
    switch (code) {
      case 'need_anchors':
        return t('quota.reasonNeedAnchors');
      case 'm_single_model':
        return t('quota.reasonMSingleModel');
      case 'm_low_share':
        return t('quota.reasonMLowShare', { minPct: p.minPct ?? 5 });
      case 'm_low_std':
        return t('quota.reasonMLowStd', { std: p.std ?? '0.00', minStd: p.minStd ?? 0.04 });
      case 'm_need_segs':
        return t('quota.reasonMNeedSegs', { need: p.need ?? 1, cur: p.cur ?? 0, req: p.req ?? 3 });
      case 'm_auto_share_or_segs':
        return t('quota.reasonMAutoShareOrSegs', { sharePct: p.sharePct ?? 0, n: p.n ?? 0 });
      case 'c_low_std':
        return t('quota.reasonCLowStd', { std: p.std ?? '0.00', minStd: p.minStd ?? 0.03 });
      case 'c_need_segs':
        return t('quota.reasonCNeedSegs', { need: p.need ?? 1, cur: p.cur ?? 0, req: p.req ?? 3 });
      case 'o_low_std':
        return t('quota.reasonOLowStd', { std: p.std ?? '0.00', minStd: p.minStd ?? 0.03 });
      case 'o_need_segs':
        return t('quota.reasonONeedSegs', { need: p.need ?? 1, cur: p.cur ?? 0, req: p.req ?? 3 });
      case 'subset_need_segs':
        return t('quota.reasonSubsetNeedSegs', { subset: subLabel || p.subset || '', need: p.need ?? 1, cur: p.cur ?? 0, req: p.req ?? 3 });
      case 'subset_collinear':
        return t('quota.reasonSubsetCollinear', { subset: subLabel || p.subset || '', vif: p.vif ?? '', maxVif: p.maxVif ?? 10 });
      case 'subset_low_effdf':
        return t('quota.reasonSubsetLowEffDf', { subset: subLabel || p.subset || '', effDf: p.effDf ?? '', minEffDf: p.minEffDf ?? 0.35 });
      default:
        return fallback || '';
    }
  }

  function renderCalibWeightStrip(subsetObj) {
    const models = Array.isArray(subsetObj?.params?.models) ? subsetObj.params.models : [];
    const cache = subsetObj?.params?.cache;
    const output = subsetObj?.params?.output;
    const items = [];
    const tipLines = [];

    const fmtCompactMult = (p) => {
      const v = Number(p?.value);
      return Number.isFinite(v) ? `${v.toFixed(2)}×` : '—';
    };

    for (const m of models) {
      const name = shortModelName(m.canonicalId);
      if (m.isAnchor) {
        items.push(`<span class="calib-weight-item num"><strong>${esc(name)}</strong> 1.00×</span>`);
        tipLines.push(`${name}: 1.00× (${t('quota.stripBase')})`);
      } else if (m.fitted) {
        items.push(`<span class="calib-weight-item num"><strong>${esc(name)}</strong> ${esc(fmtCompactMult(m))}</span>`);
        tipLines.push(`${name}: ${fmtMultWithSe(m)}${m.clamped ? ` (${t('quota.clamped')})` : ''}`);
      }
    }
    if (cache?.fitted) {
      items.push(`<span class="calib-weight-item num"><strong>${esc(t('quota.stripCache'))}</strong> ${esc(fmtCompactMult(cache))}</span>`);
      tipLines.push(`${t('quota.stripCache')}: ${fmtMultWithSe(cache)}${cache.clamped ? ` (${t('quota.clamped')})` : ''}`);
    }
    if (output?.fitted) {
      items.push(`<span class="calib-weight-item num"><strong>${esc(t('quota.stripOutput'))}</strong> ${esc(fmtCompactMult(output))}</span>`);
      tipLines.push(`${t('quota.stripOutput')}: ${fmtMultWithSe(output)}${output.clamped ? ` (${t('quota.clamped')})` : ''}`);
    }

    if (subsetObj?.exploratory) {
      tipLines.push(
        t('quota.exploratoryTip', {
          reason: formatCalibReason(subsetObj.autoReasonCode, subsetObj.autoReasonParams, subsetObj.autoReason) || t('quota.subsetIneligible')
        })
      );
    }
    if (subsetObj?.maePp != null && Number.isFinite(Number(subsetObj.maePp))) {
      tipLines.push(t('quota.maeStrip', { mae: num(subsetObj.maePp).toFixed(2) }));
    }

    if (!items.length) return '';
    return `
      <div class="calib-weight-strip is-compact" data-tip="${esc(tipLines.join('\n'))}" data-tip-anchor="1">
        ${items.join('<span class="calib-weight-sep">·</span>')}
      </div>
    `;
  }

  function renderCalibSmoothingPill(summary, cal) {
    const rawN = num(cal.rawSegmentsCount, num(cal.segmentsCount, 0));
    const segN = num(cal.segmentsCount, 0);
    const mergedN = Math.max(num(cal.coalescedCount, 0), rawN - segN);
    const huberN = num(cal.huberDownweightedCount, 0);
    if (mergedN <= 0 && huberN <= 0) return '';

    const anchorsN =
      Array.isArray(summary?.currentCycleAnchors) && summary.currentCycleAnchors.length
        ? summary.currentCycleAnchors.length
        : rawN + 1;
    const parts = [];
    if (mergedN > 0) {
      parts.push(t('quota.smoothSegSummary', { anchors: anchorsN, segs: segN, merged: mergedN }));
    }
    if (huberN > 0) {
      parts.push(t('quota.smoothHuberTag', { n: huberN }));
    }
    return `
      <span class="calib-smooth-pill num ${huberN > 0 ? 'has-huber' : ''}" data-tip="${esc(t('quota.smoothTipInfo'))}">
        ${huberN > 0 ? '<span class="calib-huber-dot" aria-hidden="true"></span>' : ''}
        <span>${esc(parts.join(' · '))}</span>
      </span>
    `;
  }

  function buildCalibrationLabHtml(summary, cal) {
    const labKey = `${summary.pool}:${summary.windowType}`;
    const activeSubset = cal.activeSubset || 'base';
    const recSubset = cal.recommendedSubset || 'base';
    const subsets = cal.subsets || {};
    const activeSubObj = subsets[activeSubset] || subsets.base || null;
    const isOpen = state.quotaLabOpenByKey.has(labKey)
      ? Boolean(state.quotaLabOpenByKey.get(labKey))
      : activeSubset !== 'base';

    const calibMode = cal.mode || state.config.quotaCalibMode || 'auto';
    const manualTag =
      calibMode === 'manual' ? ` · ${t('quota.modeManual', { mode: calibSubsetShort(activeSubset) })}` : '';

    const foldTip = `${t('quota.labSummary', { rec: calibSubsetShort(recSubset), n: num(cal.segmentsCount, 0) })}${manualTag}`;
    return `
      <div class="calib-lab-wrap">
        <button type="button" class="calib-lab-toggle ${isOpen ? 'open' : ''}" data-action="toggle-calib-lab" data-key="${esc(labKey)}" data-tip="${esc(foldTip)}" aria-expanded="${isOpen}">
          <span class="calib-lab-toggle-left">
            <span>${esc(t('quota.labTitle'))}</span>
          </span>
          <svg class="icon chevron" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
        </button>
        ${
          isOpen
            ? `<div class="calib-lab-body">
                ${renderCalibControls(summary, cal)}
                ${renderCalibAnchorSelector(summary, cal, activeSubObj)}
                ${renderCalibParamTable(cal, activeSubObj)}
                ${renderCalibResidualSvg(summary, cal, activeSubObj)}
              </div>`
            : ''
        }
      </div>
    `;
  }

  function renderCalibControls(summary, cal) {
    const calibMode = cal.mode || state.config.quotaCalibMode || 'auto';
    const activeSubset = cal.activeSubset || 'base';
    const recSubset = cal.recommendedSubset || 'base';
    const activeFactors = cal.activeFactors || subsetKeyToFactors(activeSubset);
    const recFactors = subsetKeyToFactors(recSubset);
    const factorsMeta = cal.factors || {};
    const subsets = cal.subsets || {};

    const factorDefs = [
      { key: 'M', label: t('quota.factorM'), tipTitle: t('quota.factorMTip') },
      { key: 'C', label: t('quota.factorC'), tipTitle: t('quota.factorCTip') },
      { key: 'O', label: t('quota.factorO'), tipTitle: t('quota.factorOTip') }
    ];

    const chipsHtml = factorDefs
      .map((fd) => {
        const fMeta = factorsMeta[fd.key] || {};
        const eligible = Boolean(fMeta.eligible);
        const isActive = Boolean(activeFactors[fd.key]);
        const isRec = Boolean(recFactors[fd.key]);
        const subObj = subsets[fd.key] || {};
        const cls = [
          'calib-factor-chip',
          isActive ? 'active' : '',
          isRec ? 'recommended' : '',
          !eligible ? 'dimmed' : ''
        ]
          .filter(Boolean)
          .join(' ');

        const tipLines = [fd.tipTitle || fd.label];
        if (!eligible && (fMeta.reasonCode || fMeta.reason)) {
          tipLines.push(formatCalibReason(fMeta.reasonCode, fMeta.reasonParams, fMeta.reason));
        } else {
          if (fMeta.exploratory && (fMeta.autoReasonCode || fMeta.autoReason)) {
            tipLines.push(
              `${t('quota.exploratoryBadge')}: ${formatCalibReason(fMeta.autoReasonCode, fMeta.autoReasonParams, fMeta.autoReason)}`
            );
          }
          if (subObj.loocvMaePp != null) {
            tipLines.push(`LOOCV MAE: ±${num(subObj.loocvMaePp).toFixed(2)}pp`);
          } else if (subObj.maePp != null) {
            tipLines.push(`MAE: ±${num(subObj.maePp).toFixed(2)}pp`);
          }
        }

        return `
          <button type="button" class="${cls}" data-action="toggle-calib-factor" data-factor="${fd.key}" data-pool="${esc(summary.pool)}" data-wt="${esc(summary.windowType)}" data-tip="${esc(tipLines.join('\n'))}" aria-pressed="${isActive}" ${!eligible ? 'aria-disabled="true"' : ''}>
            ${isRec ? '<span class="calib-rec-dot" aria-hidden="true"></span>' : ''}
            <span>${esc(fd.label)}</span>
          </button>
        `;
      })
      .join('');

    const manualFactors = state.config.quotaManualFactors || {};
    const requestedSubset = factorsToSubsetKey(manualFactors);
    const reqSubObj = subsets[requestedSubset];
    const fallbackWarn =
      calibMode === 'manual' && requestedSubset !== activeSubset && reqSubObj && !reqSubObj.eligible
        ? `<div class="calib-subset-warn">${esc(
            t('quota.manualFallbackHint', {
              subset: calibSubsetShort(requestedSubset),
              reason:
                formatCalibReason(reqSubObj.reasonCode, reqSubObj.reasonParams, reqSubObj.reason) ||
                t('quota.subsetIneligible'),
              fallback: calibSubsetShort(activeSubset)
            })
          )}</div>`
        : '';

    function formatCalibFactorStatusTag(key, fMeta) {
      const shortName = t(`quota.factorShort${key}`);
      const obj = fMeta || {};
      const p = obj.reasonParams && typeof obj.reasonParams === 'object' ? obj.reasonParams : {};
      if (!obj.eligible) {
        let shortVal = t('quota.tagLocked');
        switch (obj.reasonCode) {
          case 'm_single_model':
            shortVal = t('quota.tagSingleModel');
            break;
          case 'm_low_share':
            shortVal = t('quota.tagLowShare', { minPct: p.minPct ?? 5 });
            break;
          case 'm_need_segs':
          case 'c_need_segs':
          case 'o_need_segs':
            shortVal = t('quota.tagNeedSegs', { cur: p.cur ?? 0, req: p.req ?? 3 });
            break;
          case 'm_low_std':
          case 'c_low_std':
          case 'o_low_std':
            shortVal = t('quota.tagLowVar');
            break;
          case 'need_anchors':
            shortVal = t('quota.tagNeedAnchors');
            break;
          default:
            break;
        }
        const tip = formatCalibReason(obj.reasonCode, obj.reasonParams, obj.reason) || t('quota.subsetIneligible');
        return `<span class="calib-status-tag is-locked num" data-tip="${esc(`${shortName}\n${tip}`)}" tabindex="0"><strong>${esc(shortName)}</strong><span>${esc(shortVal)}</span></span>`;
      }
      if (obj.exploratory) {
        const reason = formatCalibReason(obj.autoReasonCode, obj.autoReasonParams, obj.autoReason) || t('quota.subsetIneligible');
        const tip = t('quota.exploreOnlyHint', { reason });
        return `<span class="calib-status-tag is-explore num" data-tip="${esc(`${shortName}\n${tip}`)}" tabindex="0"><strong>${esc(shortName)}</strong><span>${esc(t('quota.tagExplore'))}</span></span>`;
      }
      return `<span class="calib-status-tag is-ready num" data-tip="${esc(`${shortName}\n${t('quota.allFactorsUnlocked')}`)}" tabindex="0"><strong>${esc(shortName)}</strong><span>${esc(t('quota.tagReady'))}</span></span>`;
    }

    const allReady = factorDefs.every((fd) => {
      const m = factorsMeta[fd.key];
      return m && m.eligible && !m.exploratory;
    });
    const statusTagsHtml = allReady
      ? `<div class="calib-status-tags"><span class="calib-status-tag is-ready" data-tip="${esc(t('quota.allFactorsUnlocked'))}" tabindex="0">✓ ${esc(t('quota.tagAllReady'))}</span></div>`
      : `<div class="calib-status-tags">${factorDefs.map((fd) => formatCalibFactorStatusTag(fd.key, factorsMeta[fd.key])).join('')}</div>`;

    return `
      <div class="calib-controls-wrap">
        <div class="calib-controls-row">
          <button type="button" class="calib-auto-btn ${calibMode === 'auto' ? 'active' : ''}" data-action="set-calib-auto" data-tip="${esc(t('quota.modeAutoHelp'))}" aria-pressed="${calibMode === 'auto'}">
            <span>${esc(t('quota.modeAuto'))} (${esc(calibSubsetShort(recSubset))})</span>
          </button>
          <div class="calib-factors-group">${chipsHtml}</div>
        </div>
        ${fallbackWarn}
        ${statusTagsHtml}
      </div>
    `;
  }

  function renderCalibAnchorSelector(summary, cal, activeSubObj) {
    const avail =
      Array.isArray(cal.availableAnchorModels) && cal.availableAnchorModels.length
        ? cal.availableAnchorModels
        : cal.anchorModel
          ? [{ canonicalId: cal.anchorModel, share: 1 }]
          : [];
    const selId = `calib-anchor-${summary.pool}-${summary.windowType}`;
    const srcMap = {
      default: { cls: 'outline', text: t('quota.anchorSrcDefault') },
      user: { cls: 'accent', text: t('quota.anchorSrcUser') },
      fallback: { cls: 'warn', text: t('quota.anchorSrcFallback') }
    };
    const srcInfo = srcMap[cal.anchorSource] || srcMap.default;
    const anchorUsd =
      activeSubObj?.anchorPoolUsd != null ? fmtUsd(activeSubObj.anchorPoolUsd) : '—';

    const anchorItems = avail.map((m) => ({
      value: m.canonicalId,
      label: `${m.canonicalId} (${Math.round(num(m.share) * 100)}%)`
    }));
    const curAnchorItem = anchorItems.find((it) => it.value === cal.anchorModel) || anchorItems[0];

    return `
      <div class="calib-anchor-row">
        <div class="calib-anchor-ctrl">
          <span class="calib-anchor-lbl">${esc(t('quota.baseAnchorLabel'))}</span>
          ${renderCustomDropdown({
            id: selId,
            label: curAnchorItem?.label || cal.anchorModel || '',
            items: anchorItems,
            activeVal: cal.anchorModel,
            pickAction: 'pick-pool-anchor',
            small: true,
            mono: true,
            extraData: { pool: summary.pool }
          })}
          <span class="pill ${srcInfo.cls}">${esc(srcInfo.text)}</span>
        </div>
        <div class="calib-q-anchor num mono">
          <span>${esc(t('quota.anchorPoolQ', { usd: anchorUsd }))}</span>
          ${helpTip(t('quota.anchorPoolQHelp'))}
        </div>
      </div>
    `;
  }

  function renderCalibParamTable(cal, activeSubObj) {
    const models = Array.isArray(activeSubObj?.params?.models) ? activeSubObj.params.models : [];
    const cache = activeSubObj?.params?.cache;
    const output = activeSubObj?.params?.output;
    const baseSub = cal?.subsets?.base || null;
    const recFactors = subsetKeyToFactors(cal?.recommendedSubset || 'base');
    const trialM = cal?.subsets?.M || null;
    const trialC = cal?.subsets?.C || null;
    const trialO = cal?.subsets?.O || null;

    function buildTrialHint(trialSub, paramObj) {
      if (!trialSub || !trialSub.eligible || !paramObj || !paramObj.fitted) return '';
      const baseLoocv = baseSub?.loocvMaePp;
      const triLoocv = trialSub.loocvMaePp;
      let reason = t('quota.trialReasonChi2');
      if (trialSub.autoEligible === false && (trialSub.autoReasonCode || trialSub.autoReason)) {
        reason = formatCalibReason(trialSub.autoReasonCode, trialSub.autoReasonParams, trialSub.autoReason);
      } else if (baseLoocv != null && triLoocv != null) {
        const bStr = num(baseLoocv).toFixed(2);
        const tStr = num(triLoocv).toFixed(2);
        if (triLoocv >= baseLoocv) {
          reason = t('quota.trialReasonWorse', { trial: tStr, base: bStr });
        } else if (triLoocv > baseLoocv * 0.85) {
          reason = t('quota.trialReasonMarginal', { trial: tStr, base: bStr });
        }
      }
      const clampedStr = paramObj.clamped ? ` (${t('quota.clamped')})` : '';
      return t('quota.trialNotAdopted', {
        val: fmtMultWithSe(paramObj),
        clamped: clampedStr,
        reason
      });
    }

    const rows = [];

    for (const m of models) {
      const val = num(m.value, 1);
      let statusPill = `<span class="pill outline">${esc(t('quota.paramDefault'))}</span>`;
      let interp = t('quota.interpModelUnfit');
      let trialNote = '';
      if (m.isAnchor) {
        statusPill = `<span class="pill accent">${esc(t('quota.paramBase'))}</span>`;
        interp = t('quota.interpBase');
      } else if (m.fitted) {
        statusPill = `<span class="pill ok">${esc(t('quota.paramFitted'))}</span>`;
        if (val < 0.95) interp = t('quota.interpModelEff', { v: val.toFixed(2) });
        else if (val > 1.05) interp = t('quota.interpModelHeavy', { v: val.toFixed(2) });
        else interp = t('quota.interpModelNeutral', { v: val.toFixed(2) });
      } else if (!recFactors.M && trialM?.eligible) {
        const tm = (trialM.params?.models || []).find((x) => x.canonicalId === m.canonicalId);
        trialNote = buildTrialHint(trialM, tm);
      }
      rows.push({
        name: `${m.canonicalId} (${Math.round(num(m.share) * 100)}%)`,
        statusPill,
        valText: m.isAnchor || !m.fitted ? '1.00×' : fmtMultWithSe(m),
        clamped: Boolean(m.clamped),
        interp,
        trialNote
      });
    }

    if (cache) {
      const val = num(cache.value, 1);
      const fitted = Boolean(cache.fitted);
      const statusPill = fitted
        ? `<span class="pill ok">${esc(t('quota.paramFitted'))}</span>`
        : `<span class="pill outline">${esc(t('quota.paramDefault'))}</span>`;
      let interp = t('quota.interpCacheUnfit');
      let trialNote = '';
      if (fitted) {
        if (val < 0.85) interp = t('quota.interpCacheCheap', { v: val.toFixed(2) });
        else if (val > 1.15) interp = t('quota.interpCacheExpensive', { v: val.toFixed(2) });
        else interp = t('quota.interpCacheNeutral', { v: val.toFixed(2) });
      } else if (!recFactors.C && trialC?.eligible) {
        trialNote = buildTrialHint(trialC, trialC.params?.cache);
      }
      rows.push({
        name: t('quota.paramCacheName'),
        statusPill,
        valText: fitted ? fmtMultWithSe(cache) : '1.00×',
        clamped: Boolean(cache.clamped),
        interp,
        trialNote
      });
    }

    if (output) {
      const val = num(output.value, 1);
      const fitted = Boolean(output.fitted);
      const statusPill = fitted
        ? `<span class="pill ok">${esc(t('quota.paramFitted'))}</span>`
        : `<span class="pill outline">${esc(t('quota.paramDefault'))}</span>`;
      let interp = t('quota.interpOutUnfit');
      let trialNote = '';
      if (fitted) {
        if (val > 1.15) interp = t('quota.interpOutExpensive', { v: val.toFixed(2) });
        else if (val < 0.85) interp = t('quota.interpOutCheap', { v: val.toFixed(2) });
        else interp = t('quota.interpOutNeutral', { v: val.toFixed(2) });
      } else if (!recFactors.O && trialO?.eligible) {
        trialNote = buildTrialHint(trialO, trialO.params?.output);
      }
      rows.push({
        name: t('quota.paramOutName'),
        statusPill,
        valText: fitted ? fmtMultWithSe(output) : '1.00×',
        clamped: Boolean(output.clamped),
        interp,
        trialNote
      });
    }

    const promoNote =
      cal.promoIdentifiable === false && cal.promoAssumption && cal.promoAssumption !== 'none'
        ? `<div class="banner info" style="padding:6px 8px;font-size:11px">${esc(
            t(cal.promoAssumption === 'list_price' ? 'quota.promoNoteList' : 'quota.promoNoteFollow')
          )}</div>`
        : '';

    return `
      <div class="calib-param-list">
        ${rows
          .map(
            (r) => `
            <div class="calib-param-row">
              <div class="calib-param-top">
                <span class="calib-param-left">
                  <span class="mono" style="font-weight:500">${esc(r.name)}</span>
                  ${r.statusPill}
                </span>
                <span class="calib-param-val num mono">
                  <span>${esc(r.valText)}</span>
                  ${r.clamped ? `<span class="calib-clamp-tag">${esc(t('quota.clamped'))}</span>` : ''}
                </span>
              </div>
              <div class="calib-param-desc">${esc(r.interp)}</div>
              ${r.trialNote ? `<div class="calib-param-desc num mono" style="opacity:0.82">${esc(r.trialNote)}</div>` : ''}
            </div>
          `
          )
          .join('')}
      </div>
      ${promoNote}
    `;
  }

  function renderCalibResidualSvg(summary, cal, activeSubObj) {
    const activeSubset = cal.activeSubset || 'base';
    const baseObj = cal.subsets?.base || null;
    const fits = Array.isArray(activeSubObj?.segmentFits) ? activeSubObj.segmentFits : [];
    const smoothPillHtml = renderCalibSmoothingPill(summary, cal);

    const hasLoocv =
      baseObj?.loocvMaePp != null &&
      activeSubObj?.loocvMaePp != null &&
      Number.isFinite(Number(baseObj.loocvMaePp)) &&
      Number.isFinite(Number(activeSubObj.loocvMaePp));
    const baseErr = hasLoocv ? num(baseObj.loocvMaePp, 0) : num(baseObj?.maePp, 0);
    const curErr = hasLoocv ? num(activeSubObj.loocvMaePp, 0) : num(activeSubObj?.maePp, 0);
    const metricLbl = hasLoocv ? 'LOOCV' : 'MAE';
    const summaryLine =
      baseObj && activeSubObj
        ? activeSubset === 'base'
          ? t('quota.residualBaseOnly', {
              base: calibSubsetShort('base'),
              mae0: baseErr.toFixed(2),
              metric: metricLbl
            })
          : t('quota.residualSummary', {
              l0: calibSubsetShort('base'),
              mae0: baseErr.toFixed(2),
              cur: calibSubsetShort(activeSubset),
              mae1: curErr.toFixed(2),
              metric: metricLbl
            })
        : '';

    if (fits.length === 0) {
      return `
        <div class="calib-chart-box">
          <div class="calib-chart-head">
            <span style="font-weight:600">${esc(t('quota.residualTitle'))}</span>
            ${smoothPillHtml}
            ${summaryLine ? `<span class="muted-note num">${esc(summaryLine)}</span>` : ''}
          </div>
          <div class="muted-note" style="font-size:11px">${esc(t('quota.residualNoData'))}</div>
        </div>
      `;
    }

    const W = state.singleColWidthTier >= 2 ? 600 : state.singleColWidthTier === 1 ? 500 : 360;
    const H = 100;
    const padL = 28;
    const padR = 8;
    const padT = 11;
    const padB = 16;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    let maxPp = 1;
    for (const s of fits) {
      maxPp = Math.max(maxPp, num(s.observedPp, 0), num(s.predBasePp ?? s.predL0Pp, 0), num(s.predPp, 0));
    }
    maxPp *= 1.15;

    const showCur = activeSubset !== 'base';
    const barsPerSeg = showCur ? 3 : 2;
    const slotW = plotW / fits.length;
    const groupW = Math.min(34, slotW * 0.78);
    const gap = 1.5;
    const barW = Math.max(2, (groupW - gap * (barsPerSeg - 1)) / barsPerSeg);

    const gridYs = [0, 0.5, 1].map((r) => {
      const val = maxPp * r;
      const y = padT + plotH - r * plotH;
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-width="1"/>
        <text x="${padL - 4}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="8.5" fill="var(--fg-muted)" class="num">${val.toFixed(val >= 10 ? 0 : 1)}</text>
      `;
    }).join('');

    let hasDownweighted = false;
    const groupsHtml = fits
      .map((s, idx) => {
        const obs = Math.max(0, num(s.observedPp, 0));
        const pBase = Math.max(0, num(s.predBasePp ?? s.predL0Pp, 0));
        const p1 = Math.max(0, num(s.predPp, 0));
        const xCenter = padL + (idx + 0.5) * slotW;
        const x0 = xCenter - groupW / 2;

        const hObs = Math.max(1, (obs / maxPp) * plotH);
        const hBase = Math.max(1, (pBase / maxPp) * plotH);
        const hCur = Math.max(1, (p1 / maxPp) * plotH);

        const yObs = padT + plotH - hObs;
        const yBase = padT + plotH - hBase;
        const yCur = padT + plotH - hCur;

        const errBase = pBase - obs;
        const errCur = p1 - obs;
        const fmtSigned = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
        const mergedCnt = num(s.mergedCount, 1);
        const isDownweighted = Boolean(s.downweighted);
        if (isDownweighted) hasDownweighted = true;

        const tipLines = [
          t('quota.segTipTitle', { idx: s.idx ?? idx + 1, usd: fmtUsd(s.spendUsd) }),
          t('quota.segTipObs', { v: obs.toFixed(2) }),
          t('quota.segTipBase', { v: pBase.toFixed(2), err: fmtSigned(errBase) })
        ];
        if (showCur) {
          tipLines.push(t('quota.segTipCur', { lvl: calibSubsetShort(activeSubset), v: p1.toFixed(2), err: fmtSigned(errCur) }));
        }
        if (mergedCnt > 1) {
          tipLines.push(t('quota.segTipMerged', { n: mergedCnt }));
        }
        if (isDownweighted) {
          tipLines.push(t('quota.segTipDownweighted'));
        }

        const bx0 = x0;
        const bx1 = x0 + barW + gap;
        const bx2 = x0 + (barW + gap) * 2;
        const topBarY = Math.min(yObs, yBase, showCur ? yCur : yBase);
        const dotY = Math.max(4, topBarY - 4.5);

        return `
          <g class="calib-seg-group" data-tip="${esc(tipLines.join('\n'))}">
            <rect class="calib-seg-bg" x="${(xCenter - slotW / 2).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" rx="2"/>
            <rect x="${bx0.toFixed(1)}" y="${yObs.toFixed(1)}" width="${barW.toFixed(1)}" height="${hObs.toFixed(1)}" rx="1.5" fill="var(--accent)"/>
            <rect x="${bx1.toFixed(1)}" y="${yBase.toFixed(1)}" width="${barW.toFixed(1)}" height="${hBase.toFixed(1)}" rx="1.5" fill="var(--fg-muted)" opacity="0.55"/>
            ${showCur ? `<rect x="${bx2.toFixed(1)}" y="${yCur.toFixed(1)}" width="${barW.toFixed(1)}" height="${hCur.toFixed(1)}" rx="1.5" fill="var(--ok)"/>` : ''}
            ${isDownweighted ? `<circle cx="${xCenter.toFixed(1)}" cy="${dotY.toFixed(1)}" r="2.3" fill="var(--warn)" stroke="var(--surface)" stroke-width="0.6"/>` : ''}
            <text x="${xCenter.toFixed(1)}" y="${H - 3}" text-anchor="middle" font-size="8.5" fill="var(--fg-muted)" class="num">#${esc(s.idx ?? idx + 1)}</text>
          </g>
        `;
      })
      .join('');

    return `
      <div class="calib-chart-box">
        <div class="calib-chart-head">
          <span style="font-weight:600">${esc(t('quota.residualTitle'))}</span>
          ${smoothPillHtml}
          ${summaryLine ? `<span class="muted-note num">${esc(summaryLine)}</span>` : ''}
        </div>
        <svg class="calib-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('quota.residualTitle'))}">
          ${gridYs}
          ${groupsHtml}
        </svg>
        <div class="legend-inline">
          <span class="legend-item"><span class="legend-dot" style="background:var(--accent)"></span>${esc(t('quota.legendObs'))}</span>
          <span class="legend-item"><span class="legend-dot" style="background:var(--fg-muted);opacity:0.55"></span>${esc(t('quota.legendBase'))}</span>
          ${showCur ? `<span class="legend-item"><span class="legend-dot" style="background:var(--ok)"></span>${esc(t('quota.legendCur', { lvl: calibSubsetShort(activeSubset) }))}</span>` : ''}
          ${hasDownweighted ? `<span class="legend-item"><span class="legend-dot" style="background:var(--warn)"></span>${esc(t('quota.legendHuber'))}</span>` : ''}
        </div>
      </div>
    `;
  }

  return {
    computeRecommendedAccounts,
    renderQuotaBudget,
    buildQuotaDetailPopoverHtml,
    formatPromoLabel,
    formatCalibReason,
  };
}

  M.quotaUi = { createQuotaUi };
})();
