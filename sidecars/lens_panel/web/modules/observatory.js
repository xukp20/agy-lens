(() => {
  "use strict";
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});
/**
 * AGY Lens — Module 6: Global Cache Observatory Renderer & Helpers.
 */
const OBS_MATRIX_METRIC_IDS = ['weightedHit', 'keepRate', 'avgCost', 'totalCost', 'missPenalty', 'turns'];
const DEFAULT_OBS_GAP_BREAKPOINTS = [60, 300, 600, 3600];
const OBS_GAP_PRESETS = [2, 5, 10, 20, 60, 300, 600, 900, 1800, 3600, 7200, 21600];

/**
 * Select non-overlapping X-axis tick labels using estimated monospace glyph width
 * and actual SVG text-anchor ('start' | 'middle' | 'end').
 * Prioritizes keeping the last label, then the first label (unless colliding with last),
 * then intermediate labels left-to-right that do not overlap any kept interval.
 */
function selectNonOverlappingAxisLabels(items, minGapPx = 6) {
  const kept = new Set();
  if (!Array.isArray(items) || items.length === 0) return kept;
  const intervals = items.map((it) => {
    const text = String(it?.text ?? '');
    const estW = Math.max(14, text.length * 5.8);
    const x = Number(it?.x) || 0;
    const anchor = it?.anchor || 'middle';
    const left = anchor === 'start' ? x : anchor === 'end' ? x - estW : x - estW / 2;
    const right = anchor === 'start' ? x + estW : anchor === 'end' ? x : x + estW / 2;
    return { idx: it.idx, left, right };
  });
  const placed = [];
  const fits = (cand) =>
    placed.every((p) => cand.right + minGapPx <= p.left || cand.left >= p.right + minGapPx);
  const tryKeep = (cand) => {
    if (!cand || !fits(cand)) return false;
    placed.push(cand);
    kept.add(cand.idx);
    return true;
  };
  const last = intervals[intervals.length - 1];
  tryKeep(last);
  if (intervals.length > 1) {
    tryKeep(intervals[0]);
  }
  for (let i = 1; i < intervals.length - 1; i++) {
    tryKeep(intervals[i]);
  }
  return kept;
}

function createObservatoryUi(ctx) {
  const {
    state,
    dom,
    DEFAULT_CONFIG,
    t,
    renderCustomDropdown,
    fmt: {
      baseName,
      clamp,
      esc,
      fmtDurationMs,
      fmtPct,
      fmtTimeShort,
      fmtTokens,
      fmtUsd,
      num,
      shortModelName,
    },
  } = ctx;

  function getObsChartWidth() {
    return state.singleColWidthTier >= 2 ? 740 : state.singleColWidthTier === 1 ? 620 : 480;
  }

  function sanitizeObsGapBreakpoints(raw) {
    if (!Array.isArray(raw)) return [...DEFAULT_OBS_GAP_BREAKPOINTS];
    const set = new Set();
    for (const v of raw) {
      const n = Math.round(Number(v));
      if (Number.isFinite(n) && n >= 1 && n <= 86400) set.add(n);
    }
    const sorted = [...set].sort((a, b) => a - b).slice(0, 12);
    return sorted.length > 0 ? sorted : [...DEFAULT_OBS_GAP_BREAKPOINTS];
  }

  function fmtGapBpSec(sec) {
    const s = Math.max(1, Math.round(num(sec, 0)));
    if (s < 60) return `${s}s`;
    if (s < 3600) {
      const m = Math.floor(s / 60);
      const rem = s % 60;
      return rem === 0 ? `${m}m` : `${m}m${rem}s`;
    }
    const h = Math.floor(s / 3600);
    const remM = Math.round((s % 3600) / 60);
    return remM === 0 ? `${h}h` : `${h}h${remM}m`;
  }

  function parseGapDurationInput(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
    if (!s) return null;
    // Supports: "45", "45s", "3m", "1.5m", "45m", "2h", "1.5h", "1m30s", "1h30m"
    const hm = s.match(/^(\d+)h(\d+)m$/);
    if (hm) {
      const sec = Number(hm[1]) * 3600 + Number(hm[2]) * 60;
      return sec >= 1 && sec <= 86400 ? Math.round(sec) : null;
    }
    const ms = s.match(/^(\d+)m(\d+)s$/);
    if (ms) {
      const sec = Number(ms[1]) * 60 + Number(ms[2]);
      return sec >= 1 && sec <= 86400 ? Math.round(sec) : null;
    }
    const single = s.match(/^(\d+(?:\.\d+)?)(s|sec|m|min|h|hr)?$/);
    if (!single) return null;
    const val = Number(single[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    const unit = single[2] || 's';
    const mult = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
    const sec = Math.round(val * mult);
    return sec >= 1 && sec <= 86400 ? sec : null;
  }

  function buildGapPreviewLabels(bps) {
    const arr = sanitizeObsGapBreakpoints(bps);
    const fmtPair = (a, b) => {
      if (a < 60 && b < 60) return `${a}-${b}s`;
      if (a < 60 && b === 60) return `${a}-60s`;
      if (a >= 60 && a < 3600 && a % 60 === 0 && b < 3600 && b % 60 === 0) return `${a / 60}-${b / 60}m`;
      if (a >= 60 && a < 3600 && a % 60 === 0 && b === 3600) return `${a / 60}-60m`;
      if (a >= 3600 && a % 3600 === 0 && b >= 3600 && b % 3600 === 0) return `${a / 3600}-${b / 3600}h`;
      return `${fmtGapBpSec(a)}-${fmtGapBpSec(b)}`;
    };
    const out = [`<=${fmtGapBpSec(arr[0])}`];
    for (let i = 1; i < arr.length; i++) out.push(fmtPair(arr[i - 1], arr[i]));
    out.push(`>${fmtGapBpSec(arr[arr.length - 1])}`);
    return out;
  }

  function getObsMatrixPrefs() {
    const primary = OBS_MATRIX_METRIC_IDS.includes(state.config.obsMatrixPrimary)
      ? state.config.obsMatrixPrimary
      : DEFAULT_CONFIG.obsMatrixPrimary;
    const rawSubs = Array.isArray(state.config.obsMatrixSubMetrics)
      ? state.config.obsMatrixSubMetrics
      : DEFAULT_CONFIG.obsMatrixSubMetrics;
    const subSet = new Set();
    for (const id of rawSubs) {
      if (OBS_MATRIX_METRIC_IDS.includes(id) && id !== primary) {
        subSet.add(id);
      }
    }
    const subs = OBS_MATRIX_METRIC_IDS.filter((id) => subSet.has(id));
    return { primary, subs };
  }

  function fmtUsdCompact(v) {
    const n = num(v, 0);
    if (n <= 0) return '$0';
    if (n < 0.001) return '<$0.001';
    if (n < 0.01) return `$${n.toFixed(3)}`;
    if (n < 10) return `$${n.toFixed(2)}`;
    if (n < 100) return `$${n.toFixed(1)}`;
    return `$${Math.round(n)}`;
  }

  function fmtTurnsCompact(n) {
    const v = Math.max(0, Math.round(num(n, 0)));
    if (v >= 1000) return `${(v / 1000).toFixed(1)}kt`;
    return `${v}t`;
  }

  function getObsMetricRaw(entry, metricId, isTotal) {
    if (!entry) return null;
    const total = isTotal ? num(entry.followUpTurns, 0) : num(entry.total, 0);
    if (total <= 0) return null;
    switch (metricId) {
      case 'keepRate':
        return entry.hitRate != null ? num(entry.hitRate, 0) : null;
      case 'weightedHit':
        return entry.weightedHitRatio != null ? num(entry.weightedHitRatio, 0) : null;
      case 'avgCost':
        return num(entry.avgCostUsd, 0);
      case 'totalCost':
        return num(entry.costUsd, 0);
      case 'missPenalty':
        return num(entry.missPenaltyUsd, 0);
      case 'turns':
        return total;
      default:
        return null;
    }
  }

  function formatObsMetricCell(entry, metricId, isTotal) {
    const val = getObsMetricRaw(entry, metricId, isTotal);
    if (val === null) return '—';
    switch (metricId) {
      case 'keepRate':
      case 'weightedHit':
        return `${Math.round(val * 100)}%`;
      case 'avgCost':
      case 'totalCost':
      case 'missPenalty':
        return fmtUsdCompact(val);
      case 'turns':
        return fmtTurnsCompact(val);
      default:
        return '—';
    }
  }

  function obsHeatCellClass(primaryMetric, val, maxVal, count) {
    if (!count || count <= 0 || val === null || val === undefined) return 'heat-empty';
    if (primaryMetric === 'keepRate' || primaryMetric === 'weightedHit') {
      if (val >= 0.85) return 'heat-deep';
      if (val >= 0.65) return 'heat-soft';
      if (val >= 0.40) return 'heat-amber';
      return 'heat-coral';
    }
    if (primaryMetric === 'missPenalty') {
      if (val <= 0) return 'heat-ok-soft';
      const ratio = maxVal > 0 ? val / maxVal : 1;
      if (ratio >= 0.65) return 'heat-coral';
      if (ratio >= 0.25) return 'heat-amber';
      return 'heat-warn-soft';
    }
    if (primaryMetric === 'avgCost' || primaryMetric === 'totalCost') {
      if (val <= 0) return 'heat-neutral';
      const ratio = maxVal > 0 ? val / maxVal : 0;
      if (ratio >= 0.72) return 'heat-coral';
      if (ratio >= 0.38) return 'heat-amber';
      return 'heat-cost-lo';
    }
    // turns
    const ratio = maxVal > 0 ? val / maxVal : 0;
    if (ratio >= 0.65) return 'heat-vol-hi';
    if (ratio >= 0.25) return 'heat-vol-mid';
    return 'heat-vol-lo';
  }

  function renderObsCellInner(entry, primary, subs, isTotal) {
    const mainStr = formatObsMetricCell(entry, primary, isTotal);
    const subLines = subs
      .map((id) => formatObsMetricCell(entry, id, isTotal))
      .filter((s) => s && s !== '—')
      .map((s) => `<div class="heat-sub">${esc(s)}</div>`)
      .join('');
    return `
      <div class="heat-main">${esc(mainStr)}</div>
      ${subLines}
    `;
  }

  function renderCacheObservatory(expanded) {
    if (state.analyticsError) {
      return {
        badges: `<span class="pill bad">${esc(t('common.readFailed'))}</span>`,
        body: `<div class="banner error">${esc(state.analyticsError)}</div>`
      };
    }

    const co = state.analytics?.cacheObservatory;
    if (!co || !co.summary || num(co.summary.followUpTurns, 0) === 0) {
      return {
        badges: `<span class="pill outline">${esc(t('obs.noDataBadge'))}</span>`,
        body: `<div class="muted-note">${esc(t('obs.noDataBody'))}</div>`
      };
    }

    const sum = co.summary;
    const misses = num(sum.unexpectedFullMisses, 0);
    const cuts = num(sum.boundaryCuts, 0);
    const hitPct = fmtPct(sum.weightedFollowUpHitRatio, 1);

    let html = `
      <div class="obs-kpi-grid">
        <div class="kpi-tile">
          <span class="kpi-label">${esc(t('obs.kpiFollowHit'))}</span>
          <span class="kpi-val ${num(sum.weightedFollowUpHitRatio) >= 0.85 ? 'ok' : num(sum.weightedFollowUpHitRatio) >= 0.65 ? 'warn' : 'bad'} num mono">${hitPct}</span>
          <span class="kpi-sub num">${esc(t('obs.kpiFollowSub', { n: num(sum.followUpTurns).toLocaleString() }))}</span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">${esc(t('obs.kpiFullMiss'))}</span>
          <span class="kpi-val ${misses > 0 ? 'bad' : 'ok'} num mono">${misses}</span>
          <span class="kpi-sub num">${esc(t('obs.kpiBounceSub', { n: num(sum.bounceBackCount) }))}</span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">${esc(t('obs.kpiBoundaryCut'))}</span>
          <span class="kpi-val ${cuts > 0 ? 'warn' : ''} num mono">${cuts}</span>
          <span class="kpi-sub num">${esc(t('obs.kpiBoundarySub', { sw: num(sum.modelSwitchTurns), cmp: num(sum.compactedTurns) }))}</span>
        </div>
        <div class="kpi-tile">
          <span class="kpi-label">${esc(t('obs.kpiPenalty'))}</span>
          <span class="kpi-val ${num(sum.missPenaltyUsd) > 0 ? 'bad' : ''} num mono">${fmtUsd(sum.missPenaltyUsd)}</span>
          <span class="kpi-sub num">${esc(t('obs.kpiWastedSub', { tok: fmtTokens(sum.wastedTokens) }))}</span>
        </div>
      </div>
    `;

    if (expanded) {
      html += renderCacheObservatoryExpanded(co);
    }

    return { badges: '', body: html };
  }

  function getActiveObsModelFilter(co) {
    const matrix = Array.isArray(co?.matrix) ? co.matrix : [];
    return state.obsModelFilter === 'all' || matrix.some((m) => m.canonicalId === state.obsModelFilter)
      ? state.obsModelFilter
      : 'all';
  }

  function pointInObsSlice(ts, slice, gran) {
    const tMs = num(ts, 0);
    if (!slice || tMs <= 0) return false;
    if (gran === '1h' || gran === '1d') {
      return tMs >= slice.startMs && tMs < slice.endMs;
    }
    return tMs > slice.startMs && tMs <= slice.endMs;
  }

  function resolveObsScatterSlices(co, filteredPts, gran, activeFilter) {
    if (!gran || gran === 'all') return { slices: [], curIdx: -1, curSlice: null, prevSlice: null };
    const rawSlices = Array.isArray(co?.timeSeries?.granularities?.[gran])
      ? co.timeSeries.granularities[gran]
      : [];
    const slices = [];
    for (const sl of rawSlices) {
      // Keep slices based on full unsampled timeSeries stats so 900-point scatter
      // downsampling never drops a real period and distorts prev-period comparison.
      const stats = getObsSliceStats(sl, activeFilter);
      const pts = filteredPts.filter((pt) => pointInObsSlice(pt.completedAt, sl, gran));
      const hasFullStats = Boolean(stats && num(stats.turns, 0) > 0);
      if (!hasFullStats && pts.length === 0) continue;
      slices.push({
        slice: sl,
        stats,
        pts
      });
    }
    if (slices.length === 0) return { slices: [], curIdx: -1, curSlice: null, prevSlice: null };
    let curIdx = state.obsScatterSliceKey
      ? slices.findIndex((x) => x.slice.key === state.obsScatterSliceKey)
      : -1;
    if (curIdx < 0) curIdx = slices.length - 1;
    return {
      slices,
      curIdx,
      curSlice: slices[curIdx],
      prevSlice: curIdx > 0 ? slices[curIdx - 1] : null
    };
  }

  function syncObsScatterStripScroll() {
    const strip = dom.modulesGrid?.querySelector('.obs-scatter-strip');
    if (!strip) return;
    const active = strip.querySelector('.obs-scatter-chip.active');
    if (!active) return;
    const sRect = strip.getBoundingClientRect();
    const aRect = active.getBoundingClientRect();
    if (sRect.width <= 0) return;
    const target = strip.scrollLeft + (aRect.left - sRect.left) - (sRect.width - aRect.width) / 2;
    strip.scrollLeft = Math.max(0, Math.min(strip.scrollWidth - strip.clientWidth, target));
  }

  function renderCacheObservatoryExpanded(co) {
    const activeBps = sanitizeObsGapBreakpoints(
      Array.isArray(co.gapBreakpointsSec) && co.gapBreakpointsSec.length
        ? co.gapBreakpointsSec
        : state.config.obsGapBreakpointsSec
    );
    const buckets = Array.isArray(co.gapBuckets) && co.gapBuckets.length
      ? co.gapBuckets
      : buildGapPreviewLabels(activeBps);
    const matrix = Array.isArray(co.matrix) ? co.matrix : [];
    const activeView =
      state.obsView === 'timeline' || state.obsView === 'compare' ? state.obsView : 'matrix';

    const viewSwitchHtml = `
      <div class="obs-view-bar" data-stop-card>
        <div class="seg" role="tablist" aria-label="Observatory View">
          <button type="button" role="tab" aria-selected="${activeView === 'matrix' ? 'true' : 'false'}" class="${activeView === 'matrix' ? 'active' : ''}" data-action="set-obs-view" data-view="matrix">${esc(t('obs.viewMatrix'))}</button>
          <button type="button" role="tab" aria-selected="${activeView === 'timeline' ? 'true' : 'false'}" class="${activeView === 'timeline' ? 'active' : ''}" data-action="set-obs-view" data-view="timeline">${esc(t('obs.viewTimeline'))}</button>
          <button type="button" role="tab" aria-selected="${activeView === 'compare' ? 'true' : 'false'}" class="${activeView === 'compare' ? 'active' : ''}" data-action="set-obs-view" data-view="compare">${esc(t('obs.viewCompare'))}</button>
        </div>
      </div>
    `;

    if (activeView === 'timeline') {
      return `
        <div class="card-expanded">
          ${viewSwitchHtml}
          ${renderCacheObservatoryTimeline(co, buckets)}
        </div>
      `;
    }

    if (activeView === 'compare') {
      return `
        <div class="card-expanded">
          ${viewSwitchHtml}
          ${renderCacheObservatoryCompare(co, buckets, activeBps)}
        </div>
      `;
    }

    const scatterAll = Array.isArray(co.scatterPoints) ? co.scatterPoints : [];
    const anomalies = Array.isArray(co.topAnomalies) ? co.topAnomalies : [];
    const { primary, subs } = getObsMatrixPrefs();

    // Viz 1: Model x Idle-Gap Configurable Metric Matrix
    let matrixHtml = '';
    if (matrix.length > 0) {
      const totalColMax = matrix.reduce((mx, m) => {
        const v = getObsMetricRaw(m, primary, true);
        return v !== null && v > mx ? v : mx;
      }, 0);

      const rowsHtml = matrix
        .map((m, mIdx) => {
          const bList = Array.isArray(m.buckets) ? m.buckets : [];
          const bMap = new Map(bList.map((b) => [b.key, b]));
          const rowBucketMax = bList.reduce((mx, b) => {
            const v = getObsMetricRaw(b, primary, false);
            return v !== null && v > mx ? v : mx;
          }, 0);

          const totalCount = num(m.followUpTurns, 0);
          const totalVal = getObsMetricRaw(m, primary, true);
          const totalCls = obsHeatCellClass(primary, totalVal, totalColMax, totalCount);
          const totalPinned =
            state.obsPinnedCell &&
            state.obsPinnedCell.modelIdx === mIdx &&
            state.obsPinnedCell.bucketKey === '__total__';

          const bucketTds = buckets
            .map((bk) => {
              const b = bMap.get(bk);
              const cnt = b ? num(b.total, 0) : 0;
              if (!b || cnt === 0) {
                return `<td class="heat-cell heat-empty">—</td>`;
              }
              const val = getObsMetricRaw(b, primary, false);
              const cls = obsHeatCellClass(primary, val, rowBucketMax, cnt);
              const lowNCls = cnt < 5 ? ' heat-low-n' : '';
              const isPinned =
                state.obsPinnedCell &&
                state.obsPinnedCell.modelIdx === mIdx &&
                state.obsPinnedCell.bucketKey === bk;
              return `<td class="heat-cell ${cls}${lowNCls}${isPinned ? ' is-pinned' : ''}" data-obs-cell="1" data-model-idx="${mIdx}" data-bucket-key="${esc(bk)}" tabindex="0">${renderObsCellInner(b, primary, subs, false)}</td>`;
            })
            .join('');

          const totalLowN = totalCount > 0 && totalCount < 5 ? ' heat-low-n' : '';
          return `
            <tr>
              <td>
                <div class="obs-model-cell" title="${esc(m.canonicalId)}">
                  <span class="obs-model-name truncate">${esc(m.displayName || m.canonicalId)}</span>
                  <span class="obs-model-meta num">${num(m.followUpTurns)}t${num(m.unexpectedFullMisses) > 0 ? ` · ${num(m.unexpectedFullMisses)}m` : ''}</span>
                </div>
              </td>
              <td class="heat-cell heat-total-col ${totalCls}${totalLowN}${totalPinned ? ' is-pinned' : ''}" data-obs-cell="1" data-model-idx="${mIdx}" data-bucket-key="__total__" tabindex="0">${renderObsCellInner(m, primary, subs, true)}</td>
              ${bucketTds}
            </tr>
          `;
        })
        .join('');

      const primaryShort = t(`obs.metricShort.${primary}`);
      const primaryFull = t(`obs.metricFull.${primary}`);
      const subLegend = subs.length > 0
        ? t('obs.matrixLegendSub', { subs: subs.map((id) => t(`obs.metricShort.${id}`)).join(' / ') })
        : '';
      const legendText = t('obs.matrixLegend', { primary: primaryFull, sub: subLegend });
      const triggerLabel = `${primaryShort}${subs.length > 0 ? ` +${subs.length}` : ''}`;

      const menuHtml = state.obsMetricMenuOpen
        ? `
          <div class="obs-metric-popover" data-stop-card role="dialog" aria-label="${esc(t('obs.matrixCfgTitle'))}">
            <div class="obs-mp-head">
              <span class="obs-mp-title">${esc(t('obs.matrixCfgTitle'))}</span>
              <button type="button" class="obs-mp-reset" data-action="reset-obs-metrics">${esc(t('obs.matrixReset'))}</button>
            </div>
            <div class="obs-mp-grid obs-mp-cols-head">
              <span>${esc(t('obs.matrixColMetric'))}</span>
              <span class="obs-mp-c">${esc(t('obs.matrixColPrimary'))}</span>
              <span class="obs-mp-c">${esc(t('obs.matrixColSub'))}</span>
            </div>
            ${OBS_MATRIX_METRIC_IDS.map((id) => {
              const isPrimary = id === primary;
              const isSub = subs.includes(id);
              return `
                <div class="obs-mp-grid obs-mp-row ${isPrimary ? 'is-primary' : ''}">
                  <span class="obs-mp-name">${esc(t(`obs.metricFull.${id}`))}</span>
                  <button type="button" class="obs-mp-radio ${isPrimary ? 'active' : ''}" data-action="set-obs-primary" data-metric="${id}" aria-pressed="${isPrimary ? 'true' : 'false'}" aria-label="${esc(t(`obs.metricFull.${id}`))}">
                    <span class="obs-mp-dot"></span>
                  </button>
                  ${
                    isPrimary
                      ? `<span class="obs-mp-main-tag">${esc(t('obs.matrixPrimaryTag'))}</span>`
                      : `<button type="button" class="obs-mp-check ${isSub ? 'active' : ''}" data-action="toggle-obs-sub" data-metric="${id}" aria-pressed="${isSub ? 'true' : 'false'}" aria-label="${esc(t(`obs.metricFull.${id}`))}">${isSub ? '✓' : ''}</button>`
                  }
                </div>
              `;
            }).join('')}
            <div class="obs-mp-note">${esc(t('obs.matrixCfgNote'))}</div>
          </div>
        `
        : '';

      const maxBpLabel = fmtGapBpSec(activeBps[activeBps.length - 1]);
      const gapTriggerLabel = t('obs.gapBtnLabel', { max: maxBpLabel });
      const customBps = activeBps.filter((s) => !OBS_GAP_PRESETS.includes(s));
      const previewLabels = buildGapPreviewLabels(activeBps);

      const gapMenuHtml = state.obsGapMenuOpen
        ? `
          <div class="obs-metric-popover obs-gap-popover" data-stop-card role="dialog" aria-label="${esc(t('obs.gapCfgTitle'))}">
            <div class="obs-mp-head">
              <span class="obs-mp-title">${esc(t('obs.gapCfgTitle'))}</span>
              <button type="button" class="obs-mp-reset" data-action="reset-obs-gaps">${esc(t('obs.matrixReset'))}</button>
            </div>
            <div class="obs-gap-subhead">${esc(t('obs.gapPresetsLabel'))}</div>
            <div class="obs-gap-chips">
              ${OBS_GAP_PRESETS.map((sec) => {
                const on = activeBps.includes(sec);
                return `<button type="button" class="obs-gap-chip mono ${on ? 'active' : ''}" data-action="toggle-obs-gap-preset" data-sec="${sec}" aria-pressed="${on ? 'true' : 'false'}">${esc(fmtGapBpSec(sec))}</button>`;
              }).join('')}
            </div>
            <div class="obs-gap-subhead">${esc(t('obs.gapCustomLabel'))}</div>
            <div class="obs-gap-input-row">
              <input type="text" class="obs-gap-input mono" data-obs-gap-input="1" value="${esc(state.obsGapDraft)}" placeholder="${esc(t('obs.gapCustomPlaceholder'))}">
              <button type="button" class="btn-sm" data-action="add-obs-gap-custom">${esc(t('obs.gapAddBtn'))}</button>
            </div>
            ${state.obsGapError ? `<div class="obs-gap-err">${esc(state.obsGapError)}</div>` : ''}
            ${
              customBps.length > 0
                ? `<div class="obs-gap-custom-list">
                    <span class="obs-gap-subhead" style="margin:0">${esc(t('obs.gapCustomTags'))}</span>
                    ${customBps
                      .map(
                        (sec) =>
                          `<button type="button" class="obs-gap-chip active custom mono" data-action="remove-obs-gap-custom" data-sec="${sec}">${esc(fmtGapBpSec(sec))} ×</button>`
                      )
                      .join('')}
                  </div>`
                : ''
            }
            <div class="obs-gap-preview">
              <div class="obs-gap-subhead" style="margin:0 0 3px">${esc(t('obs.gapPreviewLabel', { n: previewLabels.length }))}</div>
              <div class="obs-gap-preview-list mono">${esc(previewLabels.join(' · '))}</div>
            </div>
            <div class="obs-mp-note">${esc(t('obs.gapCfgNote'))}</div>
          </div>
        `
        : '';

      matrixHtml = `
        <div class="obs-section">
          <div class="obs-section-head">
            <span class="obs-section-title">${esc(t('obs.matrixTitle'))}</span>
            <div class="obs-matrix-ctrls" data-stop-card>
              <div class="obs-metric-ctrl">
                <button type="button" class="obs-metric-trigger ${state.obsGapMenuOpen ? 'active' : ''}" data-action="toggle-obs-gap-menu" aria-expanded="${state.obsGapMenuOpen ? 'true' : 'false'}">
                  <span>${esc(gapTriggerLabel)}</span>
                  <span class="obs-caret" aria-hidden="true">▾</span>
                </button>
                ${gapMenuHtml}
              </div>
              <div class="obs-metric-ctrl">
                <button type="button" class="obs-metric-trigger ${state.obsMetricMenuOpen ? 'active' : ''}" data-action="toggle-obs-metric-menu" aria-expanded="${state.obsMetricMenuOpen ? 'true' : 'false'}">
                  <span>${esc(triggerLabel)}</span>
                  <span class="obs-caret" aria-hidden="true">▾</span>
                </button>
                ${menuHtml}
              </div>
            </div>
          </div>
          <div class="obs-matrix-legend">${esc(legendText)}</div>
          <div class="obs-matrix-wrap">
            <table class="obs-matrix-table${subs.length > 0 ? ' has-sub' : ''}">
              <thead>
                <tr>
                  <th>${esc(t('obs.colModel'))}</th>
                  <th class="obs-th-total">${esc(t('obs.colTotal'))}</th>
                  ${buckets.map((bk) => `<th class="mono">${esc(bk)}</th>`).join('')}
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        </div>
      `;
    }

    // Viz 2: Idle-Gap vs Hit-Rate Log Scatter Plot (with optional multi-slice stepping & prev overlay)
    const activeFilter = getActiveObsModelFilter(co);
    const scatterGran = ['1h', '5h', '1d'].includes(state.obsScatterGran) ? state.obsScatterGran : 'all';

    const filteredPts = scatterAll.filter(
      (pt) =>
        pt &&
        pt.idleGapMs != null &&
        Number.isFinite(Number(pt.idleGapMs)) &&
        (activeFilter === 'all' || pt.modelId === activeFilter)
    );

    const sliceCtx = resolveObsScatterSlices(co, filteredPts, scatterGran, activeFilter);
    const isSliced = scatterGran !== 'all';
    const curSlicePts = isSliced ? (sliceCtx.curSlice ? sliceCtx.curSlice.pts : []) : filteredPts;
    const compareActive = Boolean(isSliced && state.obsScatterComparePrev && sliceCtx.prevSlice);
    const prevSlicePts = compareActive ? sliceCtx.prevSlice.pts : [];

    const W = getObsChartWidth();
    const H = 152;
    const padL = 32;
    const padR = 12;
    const padT = 10;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxBpMs = (activeBps[activeBps.length - 1] || 3600) * 1000;
    const MAX_X_MS = Math.max(600000, Math.min(86400000 * 1.25, Math.round(maxBpMs * 1.5)));
    const LOG_MIN = Math.log10(500);     // 0.5s
    const LOG_MAX = Math.log10(MAX_X_MS);

    const xForMs = (ms) => {
      const clamped = clamp(num(ms, 500), 500, MAX_X_MS);
      const frac = (Math.log10(clamped) - LOG_MIN) / (LOG_MAX - LOG_MIN);
      return padL + frac * plotW;
    };
    const yForRatio = (r) => padT + (1 - clamp(num(r, 0), 0, 1)) * plotH;

    const candidateTicks = [
      { ms: 1000, label: '1s' },
      { ms: 5000, label: '5s' },
      { ms: 10000, label: '10s' },
      { ms: 20000, label: '20s' },
      { ms: 60000, label: '1m' },
      { ms: 300000, label: '5m' },
      { ms: 900000, label: '15m' },
      { ms: 3600000, label: '1h' },
      { ms: 7200000, label: '2h' },
      { ms: 21600000, label: '6h' },
      { ms: 86400000, label: '24h' }
    ];
    const xTicks = [];
    for (const tk of candidateTicks) {
      if (tk.ms > MAX_X_MS * 0.96) continue;
      const xPos = xForMs(tk.ms);
      if (xTicks.length === 0 || xPos - xForMs(xTicks[xTicks.length - 1].ms) >= 48) {
        xTicks.push(tk);
      }
    }
    const yTicks = [
      { r: 1, label: '100%' },
      { r: 0.5, label: '50%' },
      { r: 0, label: '0%' }
    ];

    const gridSvg = `
      ${yTicks
        .map((tk) => {
          const y = yForRatio(tk.r);
          return `
            <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-width="1"/>
            <text class="obs-axis-label mono" x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${tk.label}</text>
          `;
        })
        .join('')}
      ${xTicks
        .map((tk) => {
          const x = xForMs(tk.ms);
          return `
            <line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--line)" stroke-width="1" stroke-dasharray="2,2"/>
            <text class="obs-axis-label mono" x="${x.toFixed(1)}" y="${H - 5}" text-anchor="middle">${tk.label}</text>
          `;
        })
        .join('')}
    `;

    // Order points so anomalies always render above normal hits
    const kindOrder = { hit: 0, low_hit: 1, boundary_cut: 2, unexpected_full_miss: 3 };
    const sortedCurPts = [...curSlicePts].sort(
      (a, b) => (kindOrder[a.kind] ?? 0) - (kindOrder[b.kind] ?? 0)
    );
    const sortedPrevPts = [...prevSlicePts].sort(
      (a, b) => (kindOrder[a.kind] ?? 0) - (kindOrder[b.kind] ?? 0)
    );

    const kindLabel = (k) => {
      if (k === 'unexpected_full_miss') return t('obs.kindFullMiss');
      if (k === 'boundary_cut') return t('obs.kindBoundary');
      if (k === 'low_hit') return t('obs.kindLowHit');
      return t('obs.kindHit');
    };

    const renderScatterPointSvg = (pt, isPrevLayer = false) => {
      const cx = xForMs(pt.idleGapMs);
      const cy = yForRatio(pt.hitRatio);
      const prevStr = pt.prevHitRatio != null ? fmtPct(pt.prevHitRatio, 0) : '—';
      const curStr = fmtPct(pt.hitRatio, 0);
      const nextStr = pt.nextHitRatio != null ? fmtPct(pt.nextHitRatio, 0) : '—';
      const layerPrefix = compareActive
        ? `[${isPrevLayer ? t('obs.scatterPrevTag') : t('obs.scatterCurTag')}] `
        : '';
      const timeSuffix = pt.completedAt ? ` · ${fmtTimeShort(pt.completedAt)}` : '';
      const tipLines = [
        `${layerPrefix}${pt.displayName || pt.modelId} · ${kindLabel(pt.kind)}${timeSuffix}`,
        `${t('obs.tipIdleGap')}: ${fmtDurationMs(pt.idleGapMs)} · ${t('obs.tipStartGap')}: ${fmtDurationMs(pt.startGapMs)}`,
        `${t('obs.tipSeq')}: ${prevStr} → ${curStr} → ${nextStr}`
      ];
      if (pt.kind === 'unexpected_full_miss' || pt.kind === 'boundary_cut') {
        tipLines.push(`${t('obs.tipBounce')}: ${pt.bounceBack ? t('obs.bounceYes') : t('obs.bounceNo')}`);
        tipLines.push(`${t('obs.tipPenalty')}: ${fmtTokens(pt.wastedTokens)} tok / ${fmtUsd(pt.penaltyUsd)}`);
      }
      const tipAttr = esc(tipLines.join('\n'));

      if (isPrevLayer) {
        if (pt.kind === 'unexpected_full_miss') {
          return `<circle class="obs-pt obs-pt-prev" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2" fill="var(--surface)" fill-opacity="0.7" stroke="var(--bad)" stroke-width="1.35" stroke-dasharray="2,1.5" stroke-opacity="0.78" data-tip="${tipAttr}" tabindex="0"/>`;
        }
        if (pt.kind === 'boundary_cut') {
          const s = 4.2;
          const p1 = `${cx.toFixed(1)},${(cy - s).toFixed(1)}`;
          const p2 = `${(cx - s * 0.9).toFixed(1)},${(cy + s * 0.75).toFixed(1)}`;
          const p3 = `${(cx + s * 0.9).toFixed(1)},${(cy + s * 0.75).toFixed(1)}`;
          return `<polygon class="obs-pt obs-pt-prev" points="${p1} ${p2} ${p3}" fill="var(--surface)" fill-opacity="0.7" stroke="var(--warn)" stroke-width="1.25" stroke-opacity="0.78" data-tip="${tipAttr}" tabindex="0"/>`;
        }
        return `<circle class="obs-pt obs-pt-prev" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.0" fill="none" stroke="#a78bfa" stroke-width="1.3" stroke-opacity="0.68" data-tip="${tipAttr}"/>`;
      }

      if (pt.kind === 'unexpected_full_miss') {
        return `<circle class="obs-pt" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4" fill="var(--bad)" fill-opacity="0.92" stroke="var(--surface)" stroke-width="0.8" data-tip="${tipAttr}" tabindex="0"/>`;
      }
      if (pt.kind === 'boundary_cut') {
        const s = 4.2;
        const p1 = `${cx.toFixed(1)},${(cy - s).toFixed(1)}`;
        const p2 = `${(cx - s * 0.9).toFixed(1)},${(cy + s * 0.75).toFixed(1)}`;
        const p3 = `${(cx + s * 0.9).toFixed(1)},${(cy + s * 0.75).toFixed(1)}`;
        return `<polygon class="obs-pt" points="${p1} ${p2} ${p3}" fill="var(--warn)" fill-opacity="0.92" stroke="var(--surface)" stroke-width="0.6" data-tip="${tipAttr}" tabindex="0"/>`;
      }
      if (pt.kind === 'low_hit') {
        return `<circle class="obs-pt" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="2.6" fill="var(--fg-muted)" fill-opacity="0.55" data-tip="${tipAttr}"/>`;
      }
      return `<circle class="obs-pt" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="2.8" fill="var(--ch-uncached)" fill-opacity="0.55" data-tip="${tipAttr}"/>`;
    };

    const prevPtsSvg = sortedPrevPts.map((pt) => renderScatterPointSvg(pt, true)).join('');
    const curPtsSvg = sortedCurPts.map((pt) => renderScatterPointSvg(pt, false)).join('');

    const scatterGranSegHtml = `
      <div class="obs-ctrl-item" data-stop-card>
        <span class="obs-ctrl-lbl">${esc(t('obs.scatterSliceLbl'))}</span>
        <div class="seg seg-xs">
          <button type="button" class="${scatterGran === 'all' ? 'active' : ''}" data-action="set-obs-scatter-gran" data-gran="all">${esc(t('obs.scatterGranAll'))}</button>
          ${['1h', '5h', '1d']
            .map(
              (g) =>
                `<button type="button" class="${scatterGran === g ? 'active' : ''}" data-action="set-obs-scatter-gran" data-gran="${g}">${esc(t(`obs.gran${g}`))}</button>`
            )
            .join('')}
        </div>
      </div>
    `;

    const scatterTopBarHtml = `
      <div class="obs-ctrl-row" data-stop-card>
        ${renderObsModelSelect(matrix, activeFilter, true)}
        ${scatterGranSegHtml}
      </div>
    `;

    let scatterNavHtml = '';
    let scatterCmpLegendHtml = '';
    if (isSliced) {
      const { slices, curIdx, curSlice, prevSlice } = sliceCtx;
      if (curSlice) {
        const curLbl = fmtObsSliceLabel(curSlice.slice, scatterGran, false);
        const curTurns = num(curSlice.stats?.turns, curSlice.pts.length);
        const curHit = curSlice.stats?.weightedHitRatio;
        const canPrev = curIdx > 0;
        const canNext = curIdx < slices.length - 1;
        const chipsHtml =
          slices.length >= 2
            ? `<div class="obs-scatter-strip" data-stop-card role="listbox" aria-label="${esc(t('obs.scatterSliceLbl'))}">
                ${slices
                  .map((item, idx) => {
                    const isCur = idx === curIdx;
                    const isCmpPrev = compareActive && idx === curIdx - 1;
                    const sTurns = num(item.stats?.turns, item.pts.length);
                    return `<button type="button" role="option" aria-selected="${isCur ? 'true' : 'false'}" class="obs-scatter-chip mono${isCur ? ' active' : ''}${isCmpPrev ? ' is-compare-prev' : ''}" data-action="select-obs-scatter-slice" data-slice-key="${esc(item.slice.key)}" title="${esc(fmtObsSliceLabel(item.slice, scatterGran, false))}">${esc(fmtObsSliceLabel(item.slice, scatterGran, true))} <span class="obs-scatter-chip-cnt">${sTurns}t</span></button>`;
                  })
                  .join('')}
              </div>`
            : '';

        const fewCtaHtml =
          slices.length < 2
            ? (() => {
                const canJump7d = state.rangeKey === '5h' || state.rangeKey === 'today';
                const canJump30d = state.rangeKey === '7d';
                const btnHtml = canJump7d
                  ? `<button type="button" class="btn-sm" data-action="obs-jump-range" data-range="7d">${esc(t('obs.jumpRange7d'))}</button>`
                  : canJump30d
                    ? `<button type="button" class="btn-sm" data-action="obs-jump-range" data-range="30d">${esc(t('obs.jumpRange30d'))}</button>`
                    : '';
                return `<div class="obs-notice-row"><span class="muted-note">${esc(t('obs.scatterFewSlices', { n: slices.length }))}</span>${btnHtml}</div>`;
              })()
            : '';

        const curMetaText = `· ${curTurns}t${curHit != null ? ` · ${fmtPct(curHit, 1)}` : ''} (${curIdx + 1}/${slices.length})`;
        scatterNavHtml = `
          <div class="obs-scatter-nav" data-stop-card>
            <div class="obs-scatter-stepper">
              <button type="button" class="obs-scatter-step-btn" data-action="step-obs-scatter" data-dir="-1" aria-label="${esc(t('obs.scatterPrevBtn'))}" title="${esc(t('obs.scatterPrevBtn'))}" ${canPrev ? '' : 'disabled'}>‹</button>
              <span class="obs-scatter-cur-lbl mono num" title="${esc(`${curLbl} ${curMetaText}`)}">
                <span>${esc(curLbl)}</span>
                <span class="obs-scatter-cur-meta">${esc(curMetaText)}</span>
              </span>
              <button type="button" class="obs-scatter-step-btn" data-action="step-obs-scatter" data-dir="1" aria-label="${esc(t('obs.scatterNextBtn'))}" title="${esc(t('obs.scatterNextBtn'))}" ${canNext ? '' : 'disabled'}>›</button>
            </div>
            <button type="button" class="sort-btn obs-scatter-cmp-btn${compareActive ? ' active' : ''}" data-action="toggle-obs-scatter-compare" aria-pressed="${compareActive ? 'true' : 'false'}" ${canPrev ? '' : 'disabled'}>${esc(t('obs.scatterComparePrev'))}</button>
          </div>
          ${chipsHtml}
          ${fewCtaHtml}
        `;

        if (compareActive && prevSlice) {
          const prevLbl = fmtObsSliceLabel(prevSlice.slice, scatterGran, true);
          const curShort = fmtObsSliceLabel(curSlice.slice, scatterGran, true);
          const prevTurns = num(prevSlice.stats?.turns, prevSlice.pts.length);
          const prevHit = prevSlice.stats?.weightedHitRatio;
          let deltaBadge = '';
          if (curHit != null && prevHit != null) {
            const dpp = (curHit - prevHit) * 100;
            const dCls = dpp >= 0.5 ? 'ok' : dpp <= -0.5 ? 'bad' : 'muted-note';
            deltaBadge = `<strong class="mono num ${dCls}">${dpp >= 0 ? '+' : ''}${dpp.toFixed(1)}pp</strong>`;
          }
          scatterCmpLegendHtml = `
            <div class="obs-scatter-cmp-bar num">
              <span class="legend-item"><span class="legend-swatch" style="background:var(--ch-uncached);border-radius:50%"></span>${esc(t('obs.scatterCurTag'))} <span class="mono">${esc(curShort)}</span> (${curTurns}t${curHit != null ? ` · ${fmtPct(curHit, 1)}` : ''})</span>
              <span class="legend-item"><span class="legend-swatch obs-swatch-hollow"></span>${esc(t('obs.scatterPrevTag'))} <span class="mono">${esc(prevLbl)}</span> (${prevTurns}t${prevHit != null ? ` · ${fmtPct(prevHit, 1)}` : ''})</span>
              ${deltaBadge}
            </div>
          `;
        }
      } else {
        const canJump7d = state.rangeKey === '5h' || state.rangeKey === 'today';
        const canJump30d = state.rangeKey === '7d';
        const btnHtml = canJump7d
          ? `<button type="button" class="btn-sm" data-action="obs-jump-range" data-range="7d">${esc(t('obs.jumpRange7d'))}</button>`
          : canJump30d
            ? `<button type="button" class="btn-sm" data-action="obs-jump-range" data-range="30d">${esc(t('obs.jumpRange30d'))}</button>`
            : '';
        scatterNavHtml = `<div class="obs-notice-row"><span class="muted-note">${esc(t('obs.scatterFewSlices', { n: 0 }))}</span>${btnHtml}</div>`;
      }
    }

    const totalPlotted = sortedCurPts.length + sortedPrevPts.length;
    const scatterHtml = `
      <div class="obs-section">
        <div class="obs-section-head">
          <span class="obs-section-title">${esc(t('obs.scatterTitle'))}</span>
          <div class="legend-inline">
            <span class="legend-item"><span class="legend-swatch" style="background:var(--ch-uncached);border-radius:50%"></span>${esc(t('obs.legendHit'))}</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--bad);border-radius:50%"></span>${esc(t('obs.legendFullMiss'))}</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--warn)"></span>${esc(t('obs.legendBoundary'))}</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--fg-muted);border-radius:50%"></span>${esc(t('obs.legendLowHit'))}</span>
          </div>
        </div>
        <div class="obs-scatter-box">
          ${scatterTopBarHtml}
          ${scatterNavHtml}
          ${scatterCmpLegendHtml}
          ${
            totalPlotted > 0
              ? `<svg class="obs-scatter-svg" viewBox="0 0 ${W} ${H}" aria-label="${esc(t('obs.scatterAria'))}">
                  ${gridSvg}
                  ${prevPtsSvg}
                  ${curPtsSvg}
                </svg>`
              : `<div class="muted-note">${esc(t('obs.noScatterPoints'))}</div>`
          }
        </div>
      </div>
    `;

    // Collapsible Top Anomalies + One-Click Copy Issue Markdown
    const copyLabel =
      state.obsCopyStatus === 'copied'
        ? t('common.copied')
        : state.obsCopyStatus === 'failed'
          ? t('common.copyFailed')
          : t('obs.copyIssue');
    const copyCls = state.obsCopyStatus === 'copied' ? 'ok' : '';

    const wastedSessions = Array.isArray(co.topWastedSessions) ? co.topWastedSessions : [];
    let anomaliesHtml = '';
    if (state.obsAnomaliesOpen) {
      if (anomalies.length === 0) {
        anomaliesHtml = `<div class="muted-note">${esc(t('obs.noAnomalies'))}</div>`;
      } else {
        anomaliesHtml = `
          <div class="obs-anomaly-list">
            ${anomalies
              .map((a) => {
                const isMiss = a.kind === 'unexpected_full_miss';
                const kindPill = `<span class="pill ${isMiss ? 'bad' : 'warn'}">${esc(kindLabel(a.kind))}</span>`;
                const bouncePill = a.bounceBack ? `<span class="pill ok">${esc(t('obs.bounceBadge'))}</span>` : '';
                const reqRaw = String(a.providerRequestId || '');
                const reqShort = reqRaw ? `${reqRaw.slice(0, 14)}${reqRaw.length > 14 ? '…' : ''}` : '—';
                const seqStr = `${fmtPct(a.before?.hitRatio, 0)} → ${fmtPct(a.miss?.hitRatio, 0)} → ${a.after ? fmtPct(a.after.hitRatio, 0) : '—'}`;
                const inspectLink = a.conversationId
                  ? `<button type="button" class="quota-drill-btn" data-action="inspect-session" data-conv-id="${esc(a.conversationId)}">${esc(t('obs.inspectSession'))}</button>`
                  : '';
                return `
                  <div class="obs-anomaly-row">
                    <div class="obs-anomaly-top">
                      <div style="display:flex;align-items:center;gap:5px;min-width:0;flex-wrap:wrap">
                        <strong class="truncate" style="font-size:11.5px">${esc(a.displayName || a.modelId)}</strong>
                        ${kindPill}
                        ${bouncePill}
                      </div>
                      <span class="num mono" style="color:var(--bad);font-weight:600">-${fmtUsd(a.penaltyUsd)} <span class="muted-note" style="font-weight:400">(${fmtTokens(a.wastedTokens)} tok)</span></span>
                    </div>
                    <div class="obs-anomaly-sub num muted-note">
                      <span>${esc(t('obs.tipIdleGap'))} ${fmtDurationMs(a.idleGapMs)} / ${esc(t('obs.tipStartGap'))} ${fmtDurationMs(a.startGapMs)}</span>
                      <span class="mono" style="color:var(--fg-2)">${seqStr}</span>
                      <span class="mono truncate" title="${esc(reqRaw)}">${esc(reqShort)}</span>
                      ${inspectLink}
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        `;
      }
    }

    let wastedSessionsHtml = '';
    if (state.obsWastedSessionsOpen) {
      if (wastedSessions.length === 0) {
        wastedSessionsHtml = `<div class="muted-note">${esc(t('obs.noWastedSessions'))}</div>`;
      } else {
        wastedSessionsHtml = `
          <div class="obs-anomaly-list">
            ${wastedSessions
              .map((ws) => {
                const label = ws.title || (ws.workspace ? baseName(ws.workspace) : '') || String(ws.conversationId || '').slice(0, 8);
                const srcTag = ws.source === 'desktop' ? 'IDE' : 'CLI';
                const modelTag = ws.primaryModel ? shortModelName(ws.primaryModel) : '';
                return `
                  <button type="button" class="obs-anomaly-row session-clickable" data-action="inspect-session" data-conv-id="${esc(ws.conversationId)}">
                    <div class="obs-anomaly-top">
                      <div style="display:flex;align-items:center;gap:5px;min-width:0;flex:1">
                        <span class="pill xs outline" style="flex:none">${srcTag}</span>
                        <strong class="truncate" style="font-size:11.5px" title="${esc(label)}">${esc(label)}</strong>
                      </div>
                      <span class="num mono" style="color:var(--bad);font-weight:600;flex:none">-${fmtUsd(ws.missPenaltyUsd)} <span class="muted-note" style="font-weight:400">(${fmtTokens(ws.wastedTokens)} tok)</span></span>
                    </div>
                    <div class="obs-anomaly-sub num muted-note">
                      <span>${esc(t('obs.wastedSessionSub', { turns: num(ws.followUpTurns), misses: num(ws.unexpectedFullMisses), cuts: num(ws.boundaryCuts), hit: fmtPct(ws.weightedHitRatio, 0) }))}${modelTag ? ` · ${esc(modelTag)}` : ''}</span>
                      <span class="session-inspect-hint">${esc(t('obs.inspectSession'))}</span>
                    </div>
                  </button>
                `;
              })
              .join('')}
          </div>
        `;
      }
    }

    const actionsHtml = `
      <div class="obs-section">
        <div class="obs-actions-row">
          <button type="button" class="btn-sm" data-action="toggle-obs-anomalies">
            ${esc(state.obsAnomaliesOpen ? t('obs.hideAnomalies', { n: anomalies.length }) : t('obs.showAnomalies', { n: anomalies.length }))}
          </button>
          <button type="button" class="btn-sm" data-action="toggle-obs-wasted-sessions">
            ${esc(state.obsWastedSessionsOpen ? t('obs.hideWastedSessions', { n: wastedSessions.length }) : t('obs.showWastedSessions', { n: wastedSessions.length }))}
          </button>
          <button type="button" class="btn-sm ${copyCls}" data-action="copy-obs-issue" ${!co.issueMarkdown ? 'disabled' : ''}>
            ${esc(copyLabel)}
          </button>
        </div>
        ${anomaliesHtml}
        ${wastedSessionsHtml}
      </div>
    `;

    return `
      <div class="card-expanded">
        ${viewSwitchHtml}
        ${matrixHtml}
        ${scatterHtml}
        ${actionsHtml}
      </div>
    `;
  }

  function resolveObsGranularity(co, allowed = ['1h', '5h', '1d', '7d']) {
    const grans = co?.timeSeries?.granularities || {};
    if (state.obsTimeGran !== 'auto' && allowed.includes(state.obsTimeGran)) {
      return state.obsTimeGran;
    }
    const rk = state.rangeKey;
    const countOf = (g) => (Array.isArray(grans[g]) ? grans[g].length : 0);
    if (rk === '5h' || rk === 'today') {
      if (allowed.includes('1h') && countOf('1h') >= 2) return '1h';
      if (allowed.includes('5h') && countOf('5h') >= 2) return '5h';
      return allowed[0];
    }
    if (rk === 'custom') {
      const spanMs =
        Number(state.analytics?.range?.toMs || 0) - Number(state.analytics?.range?.fromMs || 0);
      if (spanMs > 0 && spanMs <= 24 * 3600 * 1000) {
        if (allowed.includes('1h') && countOf('1h') >= 2) return '1h';
        if (allowed.includes('5h') && countOf('5h') >= 2) return '5h';
        return allowed[0];
      }
      if (spanMs > 0 && spanMs <= 3 * 86400 * 1000) {
        if (allowed.includes('5h') && countOf('5h') >= 2) return '5h';
        if (allowed.includes('1h') && countOf('1h') >= 2) return '1h';
        if (allowed.includes('1d') && countOf('1d') >= 2) return '1d';
        return allowed[0];
      }
    }
    if (rk === '7d') {
      if (allowed.includes('1d') && countOf('1d') >= 2) return '1d';
      if (allowed.includes('5h') && countOf('5h') >= 2) return '5h';
      return allowed.includes('1h') ? '1h' : allowed[0];
    }
    if (allowed.includes('1d') && countOf('1d') >= 2) return '1d';
    if (allowed.includes('5h') && countOf('5h') >= 2) return '5h';
    return allowed.includes('1d') ? '1d' : allowed[0];
  }

  function fmtObsSliceLabel(slice, gran, short = false) {
    if (!slice) return '—';
    const d1 = new Date(slice.startMs);
    const d2 = new Date(slice.endMs);
    const p2 = (n) => String(n).padStart(2, '0');
    const md1 = `${p2(d1.getMonth() + 1)}-${p2(d1.getDate())}`;
    const md2 = `${p2(d2.getMonth() + 1)}-${p2(d2.getDate())}`;
    const hm1 = `${p2(d1.getHours())}:${p2(d1.getMinutes())}`;
    const hm2 = `${p2(d2.getHours())}:${p2(d2.getMinutes())}`;
    if (gran === '1d') {
      return short ? md1 : `${d1.getFullYear()}-${md1}`;
    }
    if (gran === '1h') {
      return short ? `${p2(d1.getHours())}:00` : `${md1} ${p2(d1.getHours())}:00`;
    }
    if (gran === '5h') {
      if (short) return `${md2} ${hm2}`;
      return md1 === md2 ? `${md1} ${hm1}–${hm2}` : `${md1} ${hm1}–${md2} ${hm2}`;
    }
    // 7d
    return `${md1}–${md2}`;
  }

  function getObsSliceStats(slice, modelFilter) {
    if (!slice) return null;
    if (!modelFilter || modelFilter === 'all') return slice.all || null;
    return slice.byModel?.[modelFilter] || null;
  }

  function mergeObsSliceStats(slices, modelFilter, gapBuckets) {
    const acc = {
      turns: 0,
      hits: 0,
      cacheReadSum: 0,
      totalInSum: 0,
      unexpMisses: 0,
      boundaryCuts: 0,
      bounceBacks: 0,
      wastedTokens: 0,
      missPenaltyUsd: 0,
      activeTurns: 0,
      activeHits: 0,
      activeCacheReadSum: 0,
      activeTotalInSum: 0,
      activeUnexpMisses: 0,
      activeBoundaryCuts: 0,
      buckets: {},
    };
    const bMap = new Map();
    for (const sl of slices) {
      const st = getObsSliceStats(sl, modelFilter);
      if (!st || !st.turns) continue;
      acc.turns += num(st.turns);
      acc.hits += num(st.hits);
      acc.cacheReadSum += num(st.cacheReadSum);
      acc.totalInSum += num(st.totalInSum);
      acc.unexpMisses += num(st.unexpMisses);
      acc.boundaryCuts += num(st.boundaryCuts);
      acc.bounceBacks += num(st.bounceBacks);
      acc.wastedTokens += num(st.wastedTokens);
      acc.missPenaltyUsd += num(st.missPenaltyUsd);
      acc.activeTurns += num(st.activeTurns);
      acc.activeHits += num(st.activeHits);
      acc.activeCacheReadSum += num(st.activeCacheReadSum);
      acc.activeTotalInSum += num(st.activeTotalInSum);
      acc.activeUnexpMisses += num(st.activeUnexpMisses);
      acc.activeBoundaryCuts += num(st.activeBoundaryCuts);
      const srcBuckets = st.buckets || {};
      for (const bk of gapBuckets) {
        const sb = srcBuckets[bk];
        if (!sb || !sb.total) continue;
        let tb = bMap.get(bk);
        if (!tb) {
          tb = { total: 0, hits: 0, cacheReadSum: 0, totalInSum: 0, unexpMisses: 0, boundaryCuts: 0, missPenaltyUsd: 0 };
          bMap.set(bk, tb);
        }
        tb.total += num(sb.total);
        tb.hits += num(sb.hits);
        tb.cacheReadSum += num(sb.cacheReadSum);
        tb.totalInSum += num(sb.totalInSum);
        tb.unexpMisses += num(sb.unexpMisses);
        tb.boundaryCuts += num(sb.boundaryCuts);
        tb.missPenaltyUsd += num(sb.missPenaltyUsd);
      }
    }
    for (const [bk, tb] of bMap.entries()) {
      acc.buckets[bk] = {
        ...tb,
        hitRate: tb.total > 0 ? tb.hits / tb.total : null,
        weightedHitRatio: tb.totalInSum > 0 ? tb.cacheReadSum / tb.totalInSum : null,
      };
    }
    return {
      ...acc,
      hitRate: acc.turns > 0 ? acc.hits / acc.turns : null,
      weightedHitRatio: acc.totalInSum > 0 ? acc.cacheReadSum / acc.totalInSum : null,
      activeHitRate: acc.activeTurns > 0 ? acc.activeHits / acc.activeTurns : null,
      activeWeightedHitRatio: acc.activeTotalInSum > 0 ? acc.activeCacheReadSum / acc.activeTotalInSum : null,
    };
  }

  function renderObsModelSelect(matrix, activeFilter, inline = false) {
    if (!Array.isArray(matrix) || matrix.length <= 1) return '';
    const items = [
      { value: 'all', label: t('obs.allModelsOption', { n: matrix.length }) },
      ...matrix.map((m) => ({
        value: m.canonicalId,
        label: `${m.displayName || m.canonicalId} (${num(m.followUpTurns)}t)`
      }))
    ];
    const activeItem = items.find((it) => it.value === activeFilter) || items[0];
    const ddHtml = renderCustomDropdown({
      id: 'obs-model',
      label: activeItem.label,
      items,
      activeVal: activeFilter,
      pickAction: 'pick-obs-model',
      small: true,
      fullWidth: !inline,
      ariaLabel: t('obs.ctrlModel')
    });
    if (inline) {
      return `<div class="obs-ctrl-item" data-stop-card><span class="obs-ctrl-lbl">${esc(t('obs.ctrlModel'))}</span>${ddHtml}</div>`;
    }
    return `<div class="obs-ctrl-row" data-stop-card><div class="obs-ctrl-item obs-ctrl-grow"><span class="obs-ctrl-lbl">${esc(t('obs.ctrlModel'))}</span>${ddHtml}</div></div>`;
  }

  function renderObsJumpRangeCta(sliceCount) {
    const canJump7d = state.rangeKey === '5h' || state.rangeKey === 'today';
    const canJump30d = state.rangeKey === '7d';
    const btnHtml = canJump7d
      ? `<button type="button" class="btn-sm" data-action="obs-jump-range" data-range="7d">${esc(t('obs.jumpRange7d'))}</button>`
      : canJump30d
        ? `<button type="button" class="btn-sm" data-action="obs-jump-range" data-range="30d">${esc(t('obs.jumpRange30d'))}</button>`
        : '';
    return `
      <div class="obs-notice-row">
        <span class="muted-note">${esc(t('obs.timelineFewSlices', { n: sliceCount }))}</span>
        ${btnHtml}
      </div>
    `;
  }

  function renderObsSliceBreakdownCard(slice, gran, modelNames, activeFilter) {
    if (!slice) return '';
    const st = getObsSliceStats(slice, activeFilter);
    if (!st || !st.turns) return '';
    const actTurns = num(st.activeTurns, 0);
    const actMissPct = actTurns > 0 ? `${((100 * num(st.activeUnexpMisses)) / actTurns).toFixed(2)}%` : '—';
    const actHitStr = actTurns > 0 && st.activeWeightedHitRatio != null ? fmtPct(st.activeWeightedHitRatio, 1) : '—';
    const allHitStr = st.weightedHitRatio != null ? fmtPct(st.weightedHitRatio, 1) : '—';

    const byModel = slice.byModel || {};
    const modelEntries = Object.entries(byModel)
      .map(([id, mst]) => ({
        id,
        name: modelNames[id] || id,
        turns: num(mst.turns),
        hit: mst.weightedHitRatio,
        actTurns: num(mst.activeTurns),
        actHit: mst.activeWeightedHitRatio,
        actMiss: num(mst.activeUnexpMisses),
      }))
      .sort((a, b) => b.turns - a.turns);

    const totalAllTurns = Math.max(1, num(slice.all?.turns, 1));
    const mixHtml = modelEntries
      .slice(0, 5)
      .map((me) => {
        const sharePct = Math.round((100 * me.turns) / totalAllTurns);
        const hVal =
          state.obsTimeZone === 'active'
            ? me.actTurns > 0
              ? me.actHit
              : null
            : me.hit;
        const hCls =
          hVal == null ? 'muted-note' : num(hVal) >= 0.85 ? 'ok' : num(hVal) >= 0.65 ? 'warn' : 'bad';
        const isFocused = activeFilter === me.id;
        return `
          <div class="obs-slice-model-row${isFocused ? ' is-focused' : ''}">
            <span class="truncate" title="${esc(me.id)}">${esc(me.name)}</span>
            <span class="mono num muted-note">${me.turns}t (${sharePct}%)</span>
            <span class="mono num ${hCls}">${hVal != null ? fmtPct(hVal, 1) : '—'}</span>
            ${me.actMiss > 0 ? `<span class="pill bad num">${me.actMiss}m</span>` : ''}
          </div>
        `;
      })
      .join('');

    const actHitCls =
      actTurns === 0 || st.activeWeightedHitRatio == null
        ? 'muted-note'
        : num(st.activeWeightedHitRatio) >= 0.85
          ? 'ok'
          : num(st.activeWeightedHitRatio) >= 0.65
            ? 'warn'
            : 'bad';
    const actMissCls = actTurns === 0 ? 'muted-note' : num(st.activeUnexpMisses) > 0 ? 'bad' : 'ok';

    return `
      <div class="obs-slice-detail">
        <div class="obs-slice-detail-head">
          <span class="obs-slice-detail-title">${esc(t('obs.sliceDetailTitle'))} · <span class="mono">${esc(fmtObsSliceLabel(slice, gran, false))}</span></span>
          <span class="mono num muted-note">${num(st.turns)}t · ${esc(t('obs.colActiveHit'))} <strong class="${actHitCls}">${actHitStr}</strong> · ${esc(t('obs.colActiveMiss'))} <strong class="${actMissCls}">${actMissPct}</strong> · ${esc(t('obs.colOverallHit'))} ${allHitStr}${num(st.missPenaltyUsd) > 0 ? ` · -${fmtUsd(st.missPenaltyUsd)}` : ''}</span>
        </div>
        ${
          modelEntries.length > 0
            ? `<div class="obs-slice-models">
                <span class="obs-slice-models-lbl">${esc(t('obs.sliceModelsLabel'))}</span>
                <div class="obs-slice-model-list">${mixHtml}</div>
              </div>`
            : ''
        }
      </div>
    `;
  }

  function renderCacheObservatoryTimeline(co, buckets) {
    const matrix = Array.isArray(co.matrix) ? co.matrix : [];
    const activeFilter = getActiveObsModelFilter(co);
    const gran = resolveObsGranularity(co, ['1h', '5h', '1d', '7d']);
    const zone = state.obsTimeZone === 'all' ? 'all' : 'active';
    const mode = state.obsTimeMode === 'heatmap' ? 'heatmap' : 'chart';
    const modelNames = co?.timeSeries?.modelNames || {};

    const rawSlices = Array.isArray(co?.timeSeries?.granularities?.[gran])
      ? co.timeSeries.granularities[gran]
      : [];
    const slices = rawSlices
      .map((sl) => ({ slice: sl, stats: getObsSliceStats(sl, activeFilter) }))
      .filter((x) => x.stats && num(x.stats.turns) > 0);

    const ctrlsHtml = `
      <div class="obs-ctrl-panel" data-stop-card>
        <div class="obs-ctrl-row">
          <div class="obs-ctrl-item">
            <span class="obs-ctrl-lbl">${esc(t('obs.ctrlSliceLen'))}</span>
            <div class="seg seg-xs">
              ${['1h', '5h', '1d', '7d']
                .map(
                  (g) =>
                    `<button type="button" class="${gran === g ? 'active' : ''}" data-action="set-obs-time-gran" data-gran="${g}">${esc(t(`obs.gran${g}`))}</button>`
                )
                .join('')}
            </div>
          </div>
          <div class="obs-ctrl-item">
            <span class="obs-ctrl-lbl">${esc(t('obs.ctrlGapScope'))}</span>
            <div class="seg seg-xs">
              <button type="button" class="${zone === 'active' ? 'active' : ''}" data-action="set-obs-time-zone" data-zone="active">${esc(t('obs.zoneActive'))}</button>
              <button type="button" class="${zone === 'all' ? 'active' : ''}" data-action="set-obs-time-zone" data-zone="all">${esc(t('obs.zoneAll'))}</button>
            </div>
          </div>
        </div>
        <div class="obs-ctrl-row">
          ${renderObsModelSelect(matrix, activeFilter, true)}
          <div class="obs-ctrl-item">
            <span class="obs-ctrl-lbl">${esc(t('obs.ctrlDisplay'))}</span>
            <div class="seg seg-xs">
              <button type="button" class="${mode === 'chart' ? 'active' : ''}" data-action="set-obs-time-mode" data-mode="chart">${esc(t('obs.timeModeChart'))}</button>
              <button type="button" class="${mode === 'heatmap' ? 'active' : ''}" data-action="set-obs-time-mode" data-mode="heatmap">${esc(t('obs.timeModeHeatmap'))}</button>
            </div>
          </div>
        </div>
      </div>
    `;

    if (slices.length === 0) {
      return `
        <div class="obs-section">
          ${ctrlsHtml}
          <div class="muted-note">${esc(t('obs.noTimelineData'))}</div>
          ${renderObsJumpRangeCta(0)}
        </div>
      `;
    }

    const selectedItem =
      slices.find((x) => x.slice.key === state.obsSelectedSliceKey) || slices[slices.length - 1];
    const selectedKey = selectedItem ? selectedItem.slice.key : '';

    let mainVizHtml = '';

    if (mode === 'chart') {
      const W = getObsChartWidth();
      const H = 216;
      const padL = 34;
      const padR = 22;
      const topY1 = 16;
      const topY2 = 128;
      const botY1 = 148;
      const botY2 = 194;
      const plotW = W - padL - padR;
      const topH = topY2 - topY1;
      const botH = botY2 - botY1;
      const nSlices = slices.length;
      const slotW = plotW / Math.max(1, nSlices);
      const barW = Math.max(4, Math.min(24, slotW * 0.62));

      const pts = slices.map((item, idx) => {
        const st = item.stats;
        const turns = zone === 'active' ? num(st.activeTurns) : num(st.turns);
        const totalTurns = num(st.turns);
        const hitRatio =
          zone === 'active'
            ? turns > 0 && st.activeWeightedHitRatio != null
              ? num(st.activeWeightedHitRatio)
              : null
            : st.weightedHitRatio != null
              ? num(st.weightedHitRatio)
              : null;
        const missCnt = zone === 'active' ? num(st.activeUnexpMisses) : num(st.unexpMisses);
        const missRate = turns > 0 ? missCnt / turns : 0;
        const cx = padL + (idx + 0.5) * slotW;
        return { item, idx, cx, turns, totalTurns, hitRatio, missCnt, missRate };
      });

      const maxTurns = Math.max(1, ...pts.map((p) => p.totalTurns));
      const maxMissRate = Math.max(0.05, ...pts.map((p) => p.missRate));
      const yHit = (r) => topY1 + (1 - clamp(r, 0, 1)) * topH;
      const yMiss = (r) => botY2 - (clamp(r, 0, maxMissRate) / maxMissRate) * botH;

      // Grid lines
      const topGrid = [1, 0.5, 0]
        .map((r) => {
          const y = yHit(r);
          return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-width="1"/>
            <text class="obs-axis-label mono" x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${Math.round(r * 100)}%</text>`;
        })
        .join('');

      const botGrid = `
        <line x1="${padL}" y1="${botY1}" x2="${W - padR}" y2="${botY1}" stroke="var(--line)" stroke-width="1" stroke-dasharray="2,2"/>
        <line x1="${padL}" y1="${botY2}" x2="${W - padR}" y2="${botY2}" stroke="var(--line)" stroke-width="1"/>
        <text class="obs-axis-label mono" x="${padL - 5}" y="${(botY1 + 3).toFixed(1)}" text-anchor="end">${(maxMissRate * 100).toFixed(0)}%</text>
        <text class="obs-axis-label mono" x="${padL - 5}" y="${(botY2 + 3).toFixed(1)}" text-anchor="end">0%</text>
        <text class="obs-band-label" x="${padL + 2}" y="${topY1 - 4}">${esc(t('obs.timelineHitBand'))}</text>
        <text class="obs-band-label" x="${padL + 2}" y="${botY1 - 4}">${esc(t('obs.timelineMissBand'))}</text>
      `;

      // Volume background bars (top band) + miss rate bars (bottom band)
      const barsSvg = pts
        .map((p) => {
          const vh = Math.max(2, (p.totalTurns / maxTurns) * topH * 0.72);
          const vy = topY2 - vh;
          const bx = p.cx - barW / 2;
          const isSel = p.item.slice.key === selectedKey;
          const mh = p.missRate > 0 ? Math.max(2.5, botY2 - yMiss(p.missRate)) : 0;
          const my = botY2 - mh;
          return `
            ${isSel ? `<rect x="${(padL + p.idx * slotW).toFixed(1)}" y="${topY1}" width="${slotW.toFixed(1)}" height="${(botY2 - topY1).toFixed(1)}" fill="var(--accent)" fill-opacity="0.09"/>` : ''}
            <rect x="${bx.toFixed(1)}" y="${vy.toFixed(1)}" width="${barW.toFixed(1)}" height="${vh.toFixed(1)}" rx="1.5" fill="var(--ch-uncached)" fill-opacity="${isSel ? '0.32' : '0.16'}"/>
            ${mh > 0 ? `<rect x="${bx.toFixed(1)}" y="${my.toFixed(1)}" width="${barW.toFixed(1)}" height="${mh.toFixed(1)}" rx="1.5" fill="var(--bad)" fill-opacity="${p.turns < 10 ? '0.55' : '0.88'}"/>` : ''}
          `;
        })
        .join('');

      // Hit ratio line segments (solid when both endpoints n>=10, dashed if either n<10, break across null)
      const segsSvg = [];
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        if (a.hitRatio === null || b.hitRatio === null) continue;
        const lowN = a.turns < 10 || b.turns < 10;
        segsSvg.push(
          `<line x1="${a.cx.toFixed(1)}" y1="${yHit(a.hitRatio).toFixed(1)}" x2="${b.cx.toFixed(1)}" y2="${yHit(b.hitRatio).toFixed(1)}" stroke="var(--ok)" stroke-width="${lowN ? '1.5' : '2'}" ${lowN ? 'stroke-dasharray="3,2.5" stroke-opacity="0.75"' : ''}/>`
        );
      }

      // Points + interactive hit columns + collision-free X ticks
      const tlLabelCandidates = pts.map((p) => {
        const isLast = p.idx === nSlices - 1;
        const isFirst = p.idx === 0;
        const anchor = isLast && nSlices > 1 ? 'end' : isFirst && nSlices > 1 ? 'start' : 'middle';
        const x = isLast && nSlices > 1 ? Math.min(W - 4, p.cx + barW / 2) : isFirst && nSlices > 1 ? Math.max(padL, p.cx - barW / 2) : p.cx;
        return {
          idx: p.idx,
          x,
          anchor,
          text: fmtObsSliceLabel(p.item.slice, gran, true),
        };
      });
      const tlKeptLabels = selectNonOverlappingAxisLabels(tlLabelCandidates, 6);
      const dotsAndCols = pts
        .map((p, arrIdx) => {
          const isSel = p.item.slice.key === selectedKey;
          const lowN = p.turns < 10;
          const fullLbl = fmtObsSliceLabel(p.item.slice, gran, false);
          const lblCand = tlLabelCandidates[arrIdx];
          const shortLbl = lblCand.text;
          const st = p.item.stats;
          const primaryHitLbl = zone === 'active' ? t('obs.colActiveHit') : t('obs.colOverallHit');
          const primaryMissLbl = zone === 'active' ? t('obs.colActiveMiss') : t('obs.kpiFullMiss');
          const secondaryHitStr =
            zone === 'active'
              ? `${t('obs.colOverallHit')}: ${st.weightedHitRatio != null ? fmtPct(st.weightedHitRatio, 1) : '—'}`
              : `${t('obs.colActiveHit')}: ${num(st.activeTurns) > 0 && st.activeWeightedHitRatio != null ? fmtPct(st.activeWeightedHitRatio, 1) : '—'}`;
          const tipLines = [
            `${fullLbl} (${p.totalTurns}t${zone === 'active' ? ` · ≤5m: ${p.turns}t` : ''})`,
            `${primaryHitLbl}: ${p.hitRatio != null ? fmtPct(p.hitRatio, 1) : '—'}${lowN && p.hitRatio != null ? ` (${t('obs.lowSampleTag')})` : ''}`,
            `${primaryMissLbl}: ${p.turns > 0 ? `${(p.missRate * 100).toFixed(2)}% (${p.missCnt}/${p.turns})` : '—'}`,
            `${secondaryHitStr} · ${t('obs.colPenalty')}: ${fmtUsd(st.missPenaltyUsd)}`,
          ];
          const dotSvg =
            p.hitRatio !== null
              ? `<circle cx="${p.cx.toFixed(1)}" cy="${yHit(p.hitRatio).toFixed(1)}" r="${isSel ? '4.5' : lowN ? '3.2' : '3.5'}" fill="${lowN ? 'var(--surface)' : 'var(--ok)'}" stroke="${isSel ? 'var(--accent)' : 'var(--ok)'}" stroke-width="${isSel ? '2' : lowN ? '1.6' : '1'}"/>`
              : '';
          const showLabel = tlKeptLabels.has(p.idx);
          const xLbl = showLabel
            ? `<text class="obs-axis-label mono" x="${lblCand.x.toFixed(1)}" y="${H - 5}" text-anchor="${lblCand.anchor}">${esc(shortLbl)}</text>`
            : '';
          const hitCol = `<rect class="obs-tl-col" x="${(padL + p.idx * slotW).toFixed(1)}" y="${topY1}" width="${slotW.toFixed(1)}" height="${(botY2 - topY1).toFixed(1)}" fill="transparent" tabindex="0" data-action="select-obs-slice" data-slice-key="${esc(p.item.slice.key)}" data-tip="${esc(tipLines.join('\n'))}"/>`;
          return `${dotSvg}${xLbl}${hitCol}`;
        })
        .join('');

      mainVizHtml = `
        <div class="obs-matrix-legend">${esc(t('obs.timelineLegend'))}</div>
        <div class="obs-scatter-box">
          <svg class="obs-timeline-svg" viewBox="0 0 ${W} ${H}" aria-label="${esc(t('obs.timelineAria'))}">
            ${topGrid}
            ${botGrid}
            ${barsSvg}
            ${segsSvg.join('')}
            ${dotsAndCols}
          </svg>
        </div>
      `;
    } else {
      // Heatmap mode: Time (rows, newest first) x Idle-Gap (columns)
      const revSlices = [...slices].reverse();
      const maxTurns = Math.max(1, ...revSlices.map((x) => num(x.stats.turns)));
      const rowsHtml = revSlices
        .map(({ slice, stats }) => {
          const isSel = slice.key === selectedKey;
          const tCnt = num(stats.turns);
          const actCnt = num(stats.activeTurns);
          const volPct = Math.max(6, Math.round((100 * tCnt) / maxTurns));
          const zoneTurns = zone === 'active' ? actCnt : tCnt;
          const allHit =
            zone === 'active'
              ? actCnt > 0
                ? stats.activeWeightedHitRatio
                : null
              : stats.weightedHitRatio;
          const zoneMisses = zone === 'active' ? num(stats.activeUnexpMisses) : num(stats.unexpMisses);
          const allCls = allHit != null ? obsHeatCellClass('weightedHit', allHit, 1, zoneTurns) : 'heat-empty';
          const allTip = `${fmtObsSliceLabel(slice, gran, false)}\n${t('obs.colTurns')}: ${tCnt} (≤5m: ${actCnt})\n${t('obs.colOverallHit')}: ${stats.weightedHitRatio != null ? fmtPct(stats.weightedHitRatio, 1) : '—'}\n${t('obs.colActiveMiss')}: ${num(stats.activeUnexpMisses)}/${actCnt}`;
          const bTds = buckets
            .map((bk) => {
              const b = stats.buckets?.[bk];
              const cnt = b ? num(b.total) : 0;
              if (!b || cnt === 0) return `<td class="heat-cell heat-empty">—</td>`;
              const val = b.weightedHitRatio != null ? num(b.weightedHitRatio) : num(b.hitRate);
              const cls = obsHeatCellClass('weightedHit', val, 1, cnt);
              const lowCls = cnt < 5 ? ' heat-low-n' : '';
              const tip = `${fmtObsSliceLabel(slice, gran, false)} · ${bk}\n${t('obs.metricFull.weightedHit')}: ${b.weightedHitRatio != null ? fmtPct(b.weightedHitRatio, 1) : '—'}\n${t('obs.metricFull.keepRate')}: ${b.hitRate != null ? fmtPct(b.hitRate, 0) : '—'} (${num(b.hits)}/${cnt})\n${t('obs.kpiFullMiss')}: ${num(b.unexpMisses)} · ${fmtUsd(b.missPenaltyUsd)}`;
              return `<td class="heat-cell ${cls}${lowCls}" data-tip="${esc(tip)}"><div class="heat-main">${Math.round(val * 100)}%</div><div class="heat-sub">${cnt}t</div></td>`;
            })
            .join('');
          return `
            <tr class="${isSel ? 'obs-row-selected' : ''}" data-action="select-obs-slice" data-slice-key="${esc(slice.key)}" style="cursor:pointer">
              <td>
                <div class="obs-period-cell">
                  <span class="obs-model-name mono truncate" title="${esc(fmtObsSliceLabel(slice, gran, false))}">${esc(fmtObsSliceLabel(slice, gran, true))}</span>
                  <div class="obs-vol-mini"><span class="obs-vol-bar" style="width:${volPct}%"></span><span class="obs-model-meta num">${tCnt}t</span></div>
                </div>
              </td>
              <td class="heat-cell heat-total-col ${allCls}${zoneTurns > 0 && zoneTurns < 5 ? ' heat-low-n' : ''}" data-tip="${esc(allTip)}"><div class="heat-main">${allHit != null ? `${Math.round(allHit * 100)}%` : '—'}</div><div class="heat-sub">${zoneTurns > 0 ? `${zoneMisses}m` : '0t'}</div></td>
              ${bTds}
            </tr>
          `;
        })
        .join('');

      mainVizHtml = `
        <div class="obs-matrix-wrap">
          <table class="obs-matrix-table has-sub">
            <thead>
              <tr>
                <th>${esc(t('obs.colPeriod'))}</th>
                <th class="obs-th-total">${esc(zone === 'active' ? '≤5m' : t('obs.colTotal'))}</th>
                ${buckets.map((bk) => `<th class="mono">${esc(bk)}</th>`).join('')}
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      `;
    }

    return `
      <div class="obs-section">
        ${ctrlsHtml}
        ${slices.length < 2 ? renderObsJumpRangeCta(slices.length) : ''}
        ${mainVizHtml}
        ${renderObsSliceBreakdownCard(selectedItem?.slice, gran, modelNames, activeFilter)}
      </div>
    `;
  }

  function resolveObsComparePeriods(co, gran, activeFilter, buckets) {
    const grans = co?.timeSeries?.granularities || {};
    const granSlices = (Array.isArray(grans[gran]) ? grans[gran] : [])
      .map((sl) => ({ slice: sl, stats: getObsSliceStats(sl, activeFilter) }))
      .filter((x) => x.stats && num(x.stats.turns) > 0);

    const canPrior3 = granSlices.length >= 3;
    const granLabel = t(`obs.gran${gran}`);
    let preset = state.obsComparePreset || 'auto';
    if (preset === 'last24_prev3d') preset = 'latest_prior3';
    if (preset === 'auto') {
      preset = canPrior3 ? 'latest_prior3' : 'latest_prev';
    }

    if (preset === 'latest_prior3' && canPrior3) {
      const latestItem = granSlices[granSlices.length - 1];
      const priorItems = granSlices.slice(Math.max(0, granSlices.length - 4), granSlices.length - 1);
      const firstLbl = fmtObsSliceLabel(priorItems[0].slice, gran, true);
      const lastPriorLbl = fmtObsSliceLabel(priorItems[priorItems.length - 1].slice, gran, true);
      const priorRange = priorItems.length === 1 ? firstLbl : `${firstLbl}–${lastPriorLbl}`;
      const latestLbl = fmtObsSliceLabel(latestItem.slice, gran, true);
      return {
        effectivePreset: 'latest_prior3',
        canPrior3,
        availableSlices: granSlices,
        periods: [
          {
            key: `prior:${gran}:${priorRange}`,
            label: `${t('obs.comparePriorSlices', { n: priorItems.length })} (${priorRange})`,
            shortLabel: priorRange,
            stats: mergeObsSliceStats(priorItems.map((x) => x.slice), activeFilter, buckets),
          },
          {
            key: latestItem.slice.key,
            label: `${t('obs.compareLatestSlice', { g: granLabel })} (${latestLbl})`,
            shortLabel: latestLbl,
            stats: latestItem.stats,
          },
        ],
      };
    }

    if (preset === 'recent3' && granSlices.length >= 3) {
      const picked = granSlices.slice(-3);
      return {
        effectivePreset: 'recent3',
        canPrior3,
        availableSlices: granSlices,
        periods: picked.map((x) => ({
          key: x.slice.key,
          label: fmtObsSliceLabel(x.slice, gran, false),
          shortLabel: fmtObsSliceLabel(x.slice, gran, true),
          stats: x.stats,
        })),
      };
    }

    if (preset === 'custom') {
      const keySet = new Set(state.obsCompareKeys || []);
      let picked = granSlices.filter((x) => keySet.has(x.slice.key)).slice(-4);
      if (picked.length < 2 && granSlices.length >= 2) {
        picked = granSlices.slice(-2);
      }
      return {
        effectivePreset: 'custom',
        canPrior3,
        availableSlices: granSlices,
        periods: picked.map((x) => ({
          key: x.slice.key,
          label: fmtObsSliceLabel(x.slice, gran, false),
          shortLabel: fmtObsSliceLabel(x.slice, gran, true),
          stats: x.stats,
        })),
      };
    }

    // Default / fallback: latest vs prev
    const picked = granSlices.slice(-2);
    return {
      effectivePreset: 'latest_prev',
      canPrior3,
      availableSlices: granSlices,
      periods: picked.map((x) => ({
        key: x.slice.key,
        label: fmtObsSliceLabel(x.slice, gran, false),
        shortLabel: fmtObsSliceLabel(x.slice, gran, true),
        stats: x.stats,
      })),
    };
  }

  function escMdCellClient(v) {
    return String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
  }

  function buildObsCompareMarkdown(periods, gapBuckets, modelLabel, metric) {
    const metricTitle = metric === 'weightedHitRatio' ? 'Token Hit %' : 'Keep Rate %';
    const lines = [];
    lines.push(`### Prompt Cache Period Comparison (AGY Lens · ${escMdCellClient(modelLabel)})`);
    lines.push('');
    lines.push(`- **Bucket metric**: ${metricTitle} (excluding Turn-0 cold starts, model switches & compactions)`);
    lines.push('');
    lines.push(`| Period | Turns | <=5m Hit % | <=5m 0%-Miss | ${gapBuckets.map(escMdCellClient).join(' | ')} |`);
    lines.push(`| --- | ---: | ---: | ---: | ${gapBuckets.map(() => '---:').join(' | ')} |`);
    for (const p of periods) {
      const st = p.stats || {};
      const actTurns = num(st.activeTurns);
      const actHit = actTurns > 0 && st.activeWeightedHitRatio != null ? fmtPct(st.activeWeightedHitRatio, 1) : '—';
      const actMiss =
        actTurns > 0
          ? `${((100 * num(st.activeUnexpMisses)) / actTurns).toFixed(2)}% (${num(st.activeUnexpMisses)}/${actTurns})`
          : '—';
      const cells = gapBuckets.map((bk) => {
        const b = st.buckets?.[bk];
        if (!b || !b.total) return '—';
        const r = metric === 'weightedHitRatio' ? b.weightedHitRatio : b.hitRate;
        return r != null ? `${Math.round(r * 100)}% (${num(b.hits)}/${num(b.total)})` : '—';
      });
      lines.push(`| ${escMdCellClient(p.label)} | ${num(st.turns)} | ${actHit} | ${actMiss} | ${cells.join(' | ')} |`);
    }
    lines.push('');
    return lines.join('\n');
  }

  function renderCacheObservatoryCompare(co, buckets, activeBps) {
    const matrix = Array.isArray(co.matrix) ? co.matrix : [];
    const activeFilter = getActiveObsModelFilter(co);
    const gran = resolveObsGranularity(co, ['5h', '1d', '7d']);
    const granLabel = t(`obs.gran${gran}`);
    const metric = state.obsCompareMetric === 'weightedHitRatio' ? 'weightedHitRatio' : 'hitRate';
    const { effectivePreset, canPrior3, availableSlices, periods } = resolveObsComparePeriods(
      co,
      gran,
      activeFilter,
      buckets
    );

    const ctrlsHtml = `
      <div class="obs-ctrl-panel" data-stop-card>
        <div class="obs-ctrl-row">
          <div class="obs-ctrl-item">
            <span class="obs-ctrl-lbl">${esc(t('obs.ctrlSliceLen'))}</span>
            <div class="seg seg-xs">
              ${['5h', '1d', '7d']
                .map(
                  (g) =>
                    `<button type="button" class="${gran === g ? 'active' : ''}" data-action="set-obs-time-gran" data-gran="${g}">${esc(t(`obs.gran${g}`))}</button>`
                )
                .join('')}
            </div>
          </div>
          <div class="obs-ctrl-item">
            <span class="obs-ctrl-lbl">${esc(t('obs.ctrlMetric'))}</span>
            <div class="seg seg-xs">
              <button type="button" class="${metric === 'hitRate' ? 'active' : ''}" data-action="set-obs-compare-metric" data-metric="hitRate">${esc(t('obs.compareMetricKeep'))}</button>
              <button type="button" class="${metric === 'weightedHitRatio' ? 'active' : ''}" data-action="set-obs-compare-metric" data-metric="weightedHitRatio">${esc(t('obs.compareMetricHit'))}</button>
            </div>
          </div>
        </div>
        ${renderObsModelSelect(matrix, activeFilter)}
        <div class="obs-ctrl-row">
          <div class="obs-ctrl-item obs-ctrl-wrap">
            <span class="obs-ctrl-lbl">${esc(t('obs.ctrlCurves'))}</span>
            <div class="obs-filter-pills">
              <button type="button" class="sort-btn ${effectivePreset === 'latest_prev' ? 'active' : ''}" data-action="set-obs-compare-preset" data-preset="latest_prev">${esc(t('obs.comparePresetLatest', { g: granLabel }))}</button>
              <button type="button" class="sort-btn ${effectivePreset === 'latest_prior3' ? 'active' : ''}" data-action="set-obs-compare-preset" data-preset="latest_prior3" ${!canPrior3 ? 'disabled' : ''}>${esc(t('obs.comparePresetPrior3', { g: granLabel }))}</button>
              <button type="button" class="sort-btn ${effectivePreset === 'recent3' ? 'active' : ''}" data-action="set-obs-compare-preset" data-preset="recent3" ${availableSlices.length < 3 ? 'disabled' : ''}>${esc(t('obs.comparePresetRecent3'))}</button>
              <button type="button" class="sort-btn ${effectivePreset === 'custom' ? 'active' : ''}" data-action="set-obs-compare-preset" data-preset="custom" ${availableSlices.length < 2 ? 'disabled' : ''}>${esc(t('obs.comparePresetCustom'))}</button>
            </div>
          </div>
        </div>
      </div>
    `;

    const selectedKeysSet = new Set(periods.map((p) => p.key));
    const customPickerHtml =
      effectivePreset === 'custom' && availableSlices.length > 0
        ? `
          <div class="obs-compare-picker" data-stop-card>
            <div class="muted-note" style="font-size:10px;margin-bottom:4px">${esc(t('obs.comparePickHint', { n: selectedKeysSet.size }))}</div>
            <div class="obs-filter-pills">
              ${availableSlices
                .slice(-14)
                .map(({ slice, stats }) => {
                  const on = selectedKeysSet.has(slice.key);
                  return `<button type="button" class="obs-gap-chip mono ${on ? 'active' : ''}" data-action="toggle-obs-compare-key" data-slice-key="${esc(slice.key)}">${esc(fmtObsSliceLabel(slice, gran, true))} (${num(stats.turns)}t)</button>`;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    if (periods.length < 2) {
      return `
        <div class="obs-section">
          ${ctrlsHtml}
          ${customPickerHtml}
          <div class="muted-note">${esc(t('obs.compareNeedTwo'))}</div>
          ${renderObsJumpRangeCta(periods.length)}
        </div>
      `;
    }

    // Colors ordered oldest -> newest so newest is always crisp emerald green
    const paletteByLen = {
      2: ['var(--bad)', 'var(--ok)'],
      3: ['var(--bad)', 'var(--warn)', 'var(--ok)'],
      4: ['var(--bad)', 'var(--warn)', 'var(--ch-uncached)', 'var(--ok)'],
    };
    const colors = paletteByLen[periods.length] || ['var(--bad)', 'var(--warn)', 'var(--ch-uncached)', 'var(--ok)'];

    // SVG Retention Curve Overlay across gapBuckets
    const W = getObsChartWidth();
    const H = 172;
    const padL = 34;
    const padR = 24;
    const padT = 14;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const nB = Math.max(1, buckets.length);
    const xForB = (idx) => (nB === 1 ? padL + plotW / 2 : padL + (idx / (nB - 1)) * plotW);
    const yForR = (r) => padT + (1 - clamp(r, 0, 1)) * plotH;

    // Active <=5m zone shading (buckets whose upper bound <= 300s)
    let activeLastIdx = -1;
    for (let i = 0; i < activeBps.length; i++) {
      if (activeBps[i] <= 300) activeLastIdx = i;
    }
    let activeShadeSvg = '';
    if (activeLastIdx >= 0 && nB > 1) {
      const stepX = plotW / (nB - 1);
      const xEnd = Math.min(W - padR, xForB(activeLastIdx) + stepX * 0.45);
      const bandW = xEnd - padL;
      activeShadeSvg = `
        <rect x="${padL}" y="${padT}" width="${bandW.toFixed(1)}" height="${plotH}" fill="var(--ok)" fill-opacity="0.06"/>
        ${bandW >= 56 ? `<text class="obs-band-label ok" x="${(padL + 4).toFixed(1)}" y="${(padT + plotH - 5).toFixed(1)}">${esc(t('obs.compareActiveZone'))}</text>` : ''}
      `;
    }

    const cmpLabelCandidates = buckets.map((bk, idx) => {
      const x = xForB(idx);
      const isLast = idx === nB - 1;
      const isFirst = idx === 0;
      const anchor = isLast && nB > 1 ? 'end' : isFirst && nB > 1 ? 'start' : 'middle';
      const tx = isLast && nB > 1 ? Math.min(W - 4, x + 6) : isFirst && nB > 1 ? Math.max(padL - 2, x - 4) : x;
      return { idx, x: tx, anchor, text: bk };
    });
    const cmpKeptLabels = selectNonOverlappingAxisLabels(cmpLabelCandidates, 6);
    const gridSvg = `
      ${[1, 0.5, 0]
        .map((r) => {
          const y = yForR(r);
          return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-width="1"/>
            <text class="obs-axis-label mono" x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${Math.round(r * 100)}%</text>`;
        })
        .join('')}
      ${buckets
        .map((bk, idx) => {
          const x = xForB(idx);
          const cand = cmpLabelCandidates[idx];
          const showLbl = cmpKeptLabels.has(idx);
          return `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--line)" stroke-width="1" stroke-dasharray="2,2"/>
            ${showLbl ? `<text class="obs-axis-label mono" x="${cand.x.toFixed(1)}" y="${H - 7}" text-anchor="${cand.anchor}">${esc(bk)}</text>` : ''}`;
        })
        .join('')}
    `;

    const curvesSvg = periods
      .map((p, pIdx) => {
        const color = colors[pIdx % colors.length];
        const isNewest = pIdx === periods.length - 1;
        const isBaseline = pIdx === 0;
        const pts = buckets.map((bk, bIdx) => {
          const b = p.stats?.buckets?.[bk];
          const cnt = b ? num(b.total) : 0;
          const val = b && cnt > 0 ? (metric === 'weightedHitRatio' ? b.weightedHitRatio : b.hitRate) : null;
          return { bk, bIdx, b, cnt, val, x: xForB(bIdx), y: val != null ? yForR(val) : null };
        });

        const segs = [];
        let prev = null;
        for (const pt of pts) {
          if (pt.val !== null) {
            if (prev) {
              const dashed = isBaseline || prev.cnt < 5 || pt.cnt < 5;
              segs.push(
                `<line x1="${prev.x.toFixed(1)}" y1="${prev.y.toFixed(1)}" x2="${pt.x.toFixed(1)}" y2="${pt.y.toFixed(1)}" stroke="${color}" stroke-width="${isNewest ? '2.4' : '1.8'}" ${dashed ? 'stroke-dasharray="4,3"' : ''} stroke-opacity="${isNewest ? '1' : '0.85'}"/>`
              );
            }
            prev = pt;
          }
        }

        const dots = pts
          .filter((pt) => pt.val !== null)
          .map((pt) => {
            const lowN = pt.cnt < 5;
            const tip = `${p.label} · ${pt.bk}\n${t('obs.metricFull.keepRate')}: ${pt.b.hitRate != null ? fmtPct(pt.b.hitRate, 0) : '—'} (${num(pt.b.hits)}/${pt.cnt})\n${t('obs.metricFull.weightedHit')}: ${pt.b.weightedHitRatio != null ? fmtPct(pt.b.weightedHitRatio, 1) : '—'}\n${t('obs.kpiFullMiss')}: ${num(pt.b.unexpMisses)} · ${fmtUsd(pt.b.missPenaltyUsd)}`;
            return `<circle class="obs-pt" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${isNewest ? '4' : '3.3'}" fill="${lowN ? 'var(--surface)' : color}" stroke="${color}" stroke-width="${lowN ? '1.7' : '1'}" data-tip="${esc(tip)}" tabindex="0"/>`;
          })
          .join('');

        return `${segs.join('')}${dots}`;
      })
      .join('');

    const legendHtml = `
      <div class="legend-inline" style="flex-wrap:wrap;margin-bottom:4px">
        ${periods
          .map((p, idx) => {
            const color = colors[idx % colors.length];
            return `<span class="legend-item"><span class="legend-swatch" style="background:${color};border-radius:50%"></span>${esc(p.label)} <span class="mono muted-note">(${num(p.stats.turns)}t)</span></span>`;
          })
          .join('')}
      </div>
    `;

    // Delta summary strip (newest vs baseline)
    const baseSt = periods[0].stats;
    const newSt = periods[periods.length - 1].stats;
    const deltaItems = [];
    if (num(baseSt.activeTurns) > 0 && num(newSt.activeTurns) > 0) {
      if (baseSt.activeWeightedHitRatio != null && newSt.activeWeightedHitRatio != null) {
        const dHitPp = (newSt.activeWeightedHitRatio - baseSt.activeWeightedHitRatio) * 100;
        const cls = dHitPp >= 0.5 ? 'ok' : dHitPp <= -0.5 ? 'bad' : '';
        deltaItems.push(
          `<span class="obs-delta-chip">${esc(t('obs.colActiveHit'))}: <span class="mono">${fmtPct(baseSt.activeWeightedHitRatio, 1)} → ${fmtPct(newSt.activeWeightedHitRatio, 1)}</span> <strong class="mono ${cls}">(${dHitPp >= 0 ? '+' : ''}${dHitPp.toFixed(1)}pp)</strong></span>`
        );
      }
      const bMiss = (100 * num(baseSt.activeUnexpMisses)) / num(baseSt.activeTurns);
      const nMiss = (100 * num(newSt.activeUnexpMisses)) / num(newSt.activeTurns);
      const dMissPp = nMiss - bMiss;
      const mCls = dMissPp <= -0.2 ? 'ok' : dMissPp >= 0.2 ? 'bad' : '';
      deltaItems.push(
        `<span class="obs-delta-chip">${esc(t('obs.colActiveMiss'))}: <span class="mono">${bMiss.toFixed(2)}% → ${nMiss.toFixed(2)}%</span> <strong class="mono ${mCls}">(${dMissPp >= 0 ? '+' : ''}${dMissPp.toFixed(2)}pp)</strong></span>`
      );
    }

    // Compact summary comparison table
    const tableRowsHtml = periods
      .map((p, idx) => {
        const st = p.stats;
        const color = colors[idx % colors.length];
        const actT = num(st.activeTurns);
        const actHitVal = actT > 0 ? st.activeWeightedHitRatio : null;
        const actHit = actHitVal != null ? fmtPct(actHitVal, 1) : '—';
        const actHitCls =
          actHitVal == null ? '' : num(actHitVal) >= 0.85 ? 'ok' : num(actHitVal) >= 0.65 ? 'warn' : 'bad';
        const actMissStr =
          actT > 0
            ? `${((100 * num(st.activeUnexpMisses)) / actT).toFixed(2)}% (${num(st.activeUnexpMisses)}/${actT})`
            : '—';
        const actMissCls = actT === 0 ? '' : num(st.activeUnexpMisses) > 0 ? 'bad' : 'ok';
        const allHit = st.weightedHitRatio != null ? fmtPct(st.weightedHitRatio, 1) : '—';
        return `
          <tr>
            <td><div class="obs-cmp-period"><span class="obs-cmp-dot" style="background:${color}"></span><span class="mono truncate" title="${esc(p.label)}">${esc(p.label)}</span></div></td>
            <td class="mono num">${num(st.turns)}</td>
            <td class="mono num ${actHitCls}">${actHit}</td>
            <td class="mono num ${actMissCls}">${actMissStr}</td>
            <td class="mono num">${allHit}</td>
            <td class="mono num ${num(st.missPenaltyUsd) > 0 ? 'bad' : ''}">${fmtUsd(st.missPenaltyUsd)}</td>
          </tr>
        `;
      })
      .join('');

    const cmpCopyLbl =
      state.obsCompareCopyStatus === 'copied'
        ? t('common.copied')
        : state.obsCompareCopyStatus === 'failed'
          ? t('common.copyFailed')
          : t('obs.compareCopyMd');
    const cmpCopyCls = state.obsCompareCopyStatus === 'copied' ? 'ok' : '';

    return `
      <div class="obs-section">
        ${ctrlsHtml}
        ${customPickerHtml}
        <div class="obs-scatter-box">
          ${legendHtml}
          <svg class="obs-compare-svg" viewBox="0 0 ${W} ${H}" aria-label="${esc(t('obs.compareAria'))}">
            ${activeShadeSvg}
            ${gridSvg}
            ${curvesSvg}
          </svg>
        </div>
        ${
          deltaItems.length > 0
            ? `<div class="obs-delta-bar"><span class="obs-delta-title">${esc(t('obs.compareDeltaTitle'))}</span><div class="obs-delta-chips">${deltaItems.join('')}</div></div>`
            : ''
        }
        <div class="obs-matrix-wrap">
          <table class="obs-matrix-table obs-cmp-table">
            <thead>
              <tr>
                <th>${esc(t('obs.colPeriod'))}</th>
                <th>${esc(t('obs.colTurns'))}</th>
                <th>${esc(t('obs.colActiveHit'))}</th>
                <th>${esc(t('obs.colActiveMiss'))}</th>
                <th>${esc(t('obs.colOverallHit'))}</th>
                <th>${esc(t('obs.colPenalty'))}</th>
              </tr>
            </thead>
            <tbody>${tableRowsHtml}</tbody>
          </table>
        </div>
        <div class="obs-actions-row">
          <button type="button" class="btn-sm ${cmpCopyCls}" data-action="copy-obs-compare">${esc(cmpCopyLbl)}</button>
        </div>
      </div>
    `;
  }

  return {
    sanitizeObsGapBreakpoints,
    fmtGapBpSec,
    parseGapDurationInput,
    buildGapPreviewLabels,
    getObsMatrixPrefs,
    getObsMetricRaw,
    formatObsMetricCell,
    obsHeatCellClass,
    renderCacheObservatory,
    getActiveObsModelFilter,
    resolveObsGranularity,
    fmtObsSliceLabel,
    getObsSliceStats,
    resolveObsScatterSlices,
    syncObsScatterStripScroll,
    resolveObsComparePeriods,
    buildObsCompareMarkdown,
    selectNonOverlappingAxisLabels,
  };
}

  M.observatory = {
    OBS_MATRIX_METRIC_IDS,
    DEFAULT_OBS_GAP_BREAKPOINTS,
    OBS_GAP_PRESETS,
    selectNonOverlappingAxisLabels,
    createObservatoryUi,
  };
})();
