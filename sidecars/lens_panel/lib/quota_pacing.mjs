// Percent observations and wall time only. Capacity estimates enter ranking, never the burn rate.
const HOUR = 3600000;
const WINDOWS = {
  '5h': { minGap: HOUR / 6, minSpan: HOUR / 2, duration: 5 * HOUR },
  '7d': { minGap: 2 * HOUR, minSpan: 12 * HOUR, duration: 168 * HOUR },
};

function remaining(summary, nowMs) {
  if (!summary || summary.stale || summary.suppressed || summary.resetConflict ||
      summary.hierarchical?.cutoffSuppressed || summary.hierarchical?.bootstrapRejected ||
      summary.syncSpendSplit?.calibrationComplete === false) return null;
  if (summary.cycleState === 'awaiting_activity') {
    // An expired anchor belongs to the previous cycle, not this fresh idle one.
    const idle = summary.projectedRemainingPct ?? 100;
    return Number.isFinite(idle) && idle <= 100 ? idle : null;
  }
  if (summary.cycleExpired || (summary.cycleState && summary.cycleState !== 'active' &&
      summary.cycleState !== 'no_anchor_inferred')) return null;
  const reset = summary.cycleResetLo ?? summary.cycleResetAt ?? summary.cycleResetHi;
  if (reset != null && reset <= nowMs) return null;
  const anchor = summary.latestAnchor;
  if (anchor?.stale || anchor?.capturedAt > nowMs ||
      nowMs - anchor?.capturedAt > WINDOWS[summary.windowType].duration) return null;
  if (Number.isFinite(anchor?.remainingPct) && anchor.remainingPct <= 0) return 0;
  if (summary.projectedRemainingPct == null && summary.spendSinceLastUsd > 0) return null;
  const value = summary.projectedRemainingPct ?? anchor?.remainingPct;
  return Number.isFinite(value) && value <= 100 ? Math.max(0, value) : null;
}

function observations(anchors, nowMs) {
  // For corrections at the same instant the highest id wins, regardless of input order.
  const byTime = new Map();
  for (const a of anchors) {
    if (!Number.isFinite(a.capturedAt) || a.capturedAt > nowMs ||
        !Number.isFinite(a.remainingPct) || a.remainingPct < 0 || a.remainingPct > 100) continue;
    const previous = byTime.get(a.capturedAt);
    if (!previous || (a.id ?? 0) >= (previous.id ?? 0)) byTime.set(a.capturedAt, a);
  }
  // Use the coarsest surviving reading for plateau detection, decline and ETA bounds.
  let step = 0;
  for (const a of byTime.values()) step = Math.max(step, a.precisionStep ?? 1);
  const points = [];
  for (const a of [...byTime.values()].sort((a, b) => a.capturedAt - b.capturedAt)) {
    const prev = points.at(-1);
    if (prev && Math.abs(a.remainingPct - prev.pct) + 1e-9 < step) {
      // Keep the two ends of a plateau so idle time participates in the slope.
      if (points.at(-2)?.pct === prev.pct) prev.time = a.capturedAt;
      else points.push({ time: a.capturedAt, pct: prev.pct });
    } else {
      points.push({ time: a.capturedAt, pct: a.remainingPct });
    }
  }
  return { points, step };
}

// For dense cycles select by rank in O(n) space. For i < j, the slope is
// <= r exactly when pct[i] + r*t[i] <= pct[j] + r*t[j]. Sweep in that order
// and count eligible earlier times with a Fenwick tree, excluding short spans.
function denseMedian(points, minGap) {
  const n = points.length;
  const eligible = new Int32Array(n);
  let count = 0;
  for (let j = 0, end = 0; j < n; j++) {
    while (points[j].time - points[end].time >= minGap) end++;
    eligible[j] = end;
    count += end;
  }
  const tree = new Int32Array(n + 1);
  const values = new Float64Array(n);
  const order = points.map((_, i) => i);
  function select(rank) {
    let high = 100 * HOUR / minGap;
    let low = -high;
    for (let iteration = 0; iteration < 60; iteration++) {
      const rate = (low + high) / 2;
      if (rate === low || rate === high) break;
      for (let i = 0; i < n; i++) {
        values[i] = points[i].pct + rate * ((points[i].time - points[0].time) / HOUR);
      }
      order.sort((a, b) => values[a] - values[b] || a - b);
      tree.fill(0);
      let below = 0;
      for (const j of order) {
        for (let k = eligible[j]; k > 0; k -= k & -k) below += tree[k];
        for (let k = j + 1; k <= n; k += k & -k) tree[k]++;
      }
      if (below < rank) low = rate;
      else high = rate;
    }
    return high;
  }
  const lower = select(Math.ceil(count / 2));
  return count % 2 ? lower : (lower + select(count / 2 + 1)) / 2;
}

function medianDecline(points, minGap) {
  const n = points.length;
  if (n > 256) return denseMedian(points, minGap);
  const rates = new Float64Array(n * (n - 1) / 2);
  let count = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const span = points[j].time - points[i].time;
      if (span >= minGap) rates[count++] = (points[i].pct - points[j].pct) * HOUR / span;
    }
  }
  const sorted = rates.subarray(0, count).sort();
  return (sorted[Math.floor((count - 1) / 2)] + sorted[Math.floor(count / 2)]) / 2;
}

// etaRange contains absolute Unix milliseconds. Compare the whole depletion interval
// with the reset interval, so an overlap doesn't claim early exhaustion or surplus.
export function computeQuotaPacing(summary, nowMs = Date.now()) {
  const windowType = summary.windowType;
  const uncertain = (reason) => ({ status: 'uncertain', limitingWindow: null, etaRange: null, reason });
  const config = WINDOWS[windowType];
  if (!config) return uncertain('unknown_window');
  const rem = remaining(summary, nowMs);
  if (rem == null || summary.cycleExpired || summary.cycleState === 'awaiting_activity') {
    return uncertain('unknown_headroom');
  }
  if (rem <= 0) {
    return { status: 'exhausted', limitingWindow: windowType, etaRange: null, reason: 'depleted' };
  }
  const lo = summary.cycleResetLo ?? summary.cycleResetAt;
  const hi = summary.cycleResetHi ?? summary.cycleResetAt;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) return uncertain('unknown_reset');

  const cutoff = summary.hierarchical?.cutoffMs;
  const current = summary.currentCycleAnchors || [];
  const anchors = cutoff ? current.filter((a) => a.capturedAt >= cutoff) : current;
  const { points, step } = observations(anchors, nowMs);
  const { minGap, minSpan } = config;
  if (points.length < 3 || points.at(-1).time - points[0].time < minSpan) return uncertain('cold_start');
  if (!(step > 0) || !Number.isFinite(step)) return uncertain('unknown_precision');
  const decline = points[0].pct - points.at(-1).pct;
  if (decline + 1e-9 < 2 * step) return uncertain('insufficient_decline');
  const drops = points.filter((p, i) => i > 0 && p.pct < points[i - 1].pct);
  if (drops.length < 2 || drops.at(-1).time - drops[0].time < minGap) return uncertain('burst');
  if (nowMs - drops.at(-1).time >= minSpan) return uncertain('idle');
  const rate = medianDecline(points, minGap);
  if (!(rate > 0)) return uncertain('zero_rate');

  // Half a step at the current reading and one step across the two endpoints.
  const relativeError = step / decline;
  const low = Math.floor(nowMs + Math.max(0, rem - step / 2) * HOUR / (rate * (1 + relativeError)));
  const high = Math.ceil(nowMs + (rem + step / 2) * HOUR / (rate * (1 - relativeError)));
  const status = high < lo ? 'ahead' : low > hi ? 'surplus-expiring' : 'on-track';
  const reason = high < lo ? 'before_reset' : low > hi ? 'after_reset' : 'overlaps_reset';
  return { status, limitingWindow: windowType, etaRange: [low, high], reason };
}

function capacity(summary) {
  if (summary.hierarchical?.isColdStartPriorOnly || summary.hierarchical?.pricingMismatch ||
      (summary.estimation?.derivedFrom7d && summary.coupling?.confidence === 'low')) return null;
  const usd = summary.estimation?.estimatedPoolUsd;
  return Number.isFinite(usd) && usd > 0 ? usd : null;
}

function surplusExpiry(s, nowMs) {
  const lo = s.cycleResetLo ?? s.cycleResetAt;
  const hi = s.cycleResetHi ?? s.cycleResetAt;
  return s.pacing?.status === 'surplus-expiring' && lo > nowMs && hi >= lo &&
    s.pacing.etaRange?.[0] > hi ? hi : Infinity;
}

export function rankRecommendedAccounts(byAccount, { nowMs = Date.now() } = {}) {
  function rank(pool) {
    const candidates = [];
    for (const { account, summaries = [] } of byAccount || []) {
      if (!account?.id || account.archivedAt != null || account.archived) continue;
      const five = summaries.find((s) => s.pool === pool && s.windowType === '5h');
      const week = summaries.find((s) => s.pool === pool && s.windowType === '7d');
      const r5 = remaining(five, nowMs);
      const r7 = remaining(week, nowMs);
      if (!(r5 > 10 && r7 > 0)) continue;
      const c5 = capacity(five);
      const c7 = capacity(week);
      candidates.push({
        accountId: account.id,
        tier: account.tier || 'unknown',
        pct: Math.min(r5, r7),
        usd: c5 && c7 ? Math.min(c5 * r5, c7 * r7) / 100 : null,
        expiry: Math.min(surplusExpiry(five, nowMs), surplusExpiry(week, nowMs)),
      });
    }
    if (!candidates.length) return { accountId: '', reason: 'no_usable_headroom' };
    // Compare every candidate on the same basis. Mixing percentages and USD
    // pairwise would make the winner depend on the order accounts arrived in.
    const useUsd = candidates.every((c) => c.usd != null);
    if (!useUsd && candidates.some((c) => c.tier !== candidates[0].tier)) {
      return { accountId: '', reason: 'incomparable_tiers' };
    }
    const key = useUsd ? 'usd' : 'pct';
    candidates.sort((a, b) => b[key] - a[key]);
    const best = candidates[0];
    const leaders = candidates.filter((c) => c[key] >= best[key] * 0.85);
    leaders.sort((a, b) => a.expiry - b.expiry);
    const winner = leaders[0];
    if (leaders[1]?.expiry === winner.expiry && leaders[1][key] === winner[key]) {
      return { accountId: '', reason: 'tie' };
    }
    return {
      accountId: winner.accountId,
      reason: winner.expiry < Infinity && leaders.length > 1 ? 'surplus_expiring' : useUsd ? 'headroom_usd' : 'headroom_pct',
    };
  }

  const byPool = { gemini: rank('gemini'), '3p': rank('3p') };
  return { bestGeminiId: byPool.gemini.accountId, best3pId: byPool['3p'].accountId, byPool };
}
