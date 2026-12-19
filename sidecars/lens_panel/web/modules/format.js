(() => {
  "use strict";
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});
/**
 * AGY Lens — Formatting, Escaping, Account Helpers & Quota Reset Parser.
 */
function downloadTextBlob(filename, content, mimeType) {
  if (!globalThis.document?.body || !globalThis.URL?.createObjectURL || !globalThis.Blob) return false;
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  try {
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    return true;
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

async function copyTextToClipboard(text) {
  try {
    if (globalThis.navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Clipboard permissions can be unavailable in embedded panels.
  }
  if (!globalThis.document?.body || !document.execCommand) return false;
  const previous = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;left:-9999px;top:0';
  document.body.appendChild(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previous?.focus?.();
  }
}

function createFormatHelpers({ state, DEFAULT_CONFIG, t }) {
  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function helpTip(tipText) {
    return `<button type="button" class="help-tip" data-tip="${esc(tipText)}" data-stop-card aria-label="${esc(t('common.help'))}">?</button>`;
  }

  function num(val, fallback = 0) {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function fmtTokens(n) {
    const v = num(n, 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 1e5 ? 0 : 1)}k`;
    return `${Math.round(v)}`;
  }

  function fmtUsd(n, digits = 2) {
    const v = num(n, 0);
    if (v > 0 && v < 0.01 && digits === 2) return `$${v.toFixed(4)}`;
    return `$${v.toFixed(digits)}`;
  }

  function fmtPct(ratio, digits = 1) {
    return `${(clamp(num(ratio, 0), 0, 1) * 100).toFixed(digits)}%`;
  }

  function fmtPctDirect(pct, precisionStep) {
    const v = clamp(num(pct, 0), 0, 100);
    if (precisionStep != null && precisionStep <= 0.01) return `${v.toFixed(2)}%`;
    if (precisionStep != null && precisionStep <= 0.1) return `${v.toFixed(1)}%`;
    if (Math.abs(v - Math.round(v)) > 0.001) return `${v.toFixed(2)}%`;
    return `${Math.round(v)}%`;
  }

  function fmtDurationMs(ms) {
    if (ms == null) return '—';
    const v = num(ms, -1);
    if (v < 0) return '—';
    if (v === 0) return '0ms';
    if (v < 1000) return `${Math.round(v)}ms`;
    if (v < 60000) return `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}s`;
    const mins = Math.floor(v / 60000);
    if (mins < 60) {
      const remS = Math.round((v % 60000) / 1000);
      return remS > 0 && mins < 10 ? `${mins}m${remS}s` : `${mins}m`;
    }
    const hrs = Math.floor(mins / 60);
    const remM = mins % 60;
    return `${hrs}h${remM ? remM + 'm' : ''}`;
  }

  function fmtRelTime(tsMs) {
    if (!tsMs) return '—';
    const diff = Math.max(0, Date.now() - num(tsMs, 0));
    const sec = Math.floor(diff / 1000);
    if (sec < 5) return t('common.justNow');
    if (sec < 60) return t('common.secAgo', { n: sec });
    const min = Math.floor(sec / 60);
    if (min < 60) return t('common.minAgo', { n: min });
    const hr = Math.floor(min / 60);
    if (hr < 24) return t('common.hrAgo', { n: hr });
    const day = Math.floor(hr / 24);
    return t('common.dayAgo', { n: day });
  }

  function fmtTimeShort(tsMs) {
    if (!tsMs) return '—';
    const d = new Date(num(tsMs));
    if (Number.isNaN(d.getTime())) return '—';
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtResetClock(tsMs) {
    if (!tsMs) return '—';
    const d = new Date(num(tsMs));
    if (Number.isNaN(d.getTime())) return '—';
    const now = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return hhmm;
    }
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
  }

  function fmtTimeHms(tsMs) {
    if (!tsMs) return '—';
    const d = new Date(num(tsMs));
    if (Number.isNaN(d.getTime())) return '—';
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtElapsedAge(ms) {
    const sec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    const remS = sec % 60;
    if (min < 60) return `${min}m ${String(remS).padStart(2, '0')}s`;
    const hr = Math.floor(min / 60);
    const remM = min % 60;
    if (hr < 24) return remM > 0 ? `${hr}h ${remM}m` : `${hr}h`;
    const days = Math.floor(hr / 24);
    const remH = hr % 24;
    return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  }

  function fmtLatencyMs(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
    const v = Number(ms);
    if (v < 1000) return `${Math.round(v)}ms`;
    const s = v / 1000;
    return s >= 10 ? `${s.toFixed(1)}s` : `${s.toFixed(2)}s`;
  }

  function fmtTps(val) {
    if (val === null || val === undefined || !Number.isFinite(Number(val)) || Number(val) <= 0) return '—';
    const v = Number(val);
    return v >= 100 ? `${Math.round(v)}` : v.toFixed(1);
  }

  function evaluateLiveCacheFreshness(lc, nowMs = Date.now()) {
    if (!lc || !lc.lastReplyAtMs) return null;
    const elapsedMs = Math.max(0, nowMs - Number(lc.lastReplyAtMs));
    const elapsedSec = elapsedMs / 1000;
    const replyTimeStr = fmtResetClock(lc.lastReplyAtMs);
    const ageStr = fmtElapsedAge(elapsedMs);

    if (lc.lastTurnCold) {
      return {
        cls: 'outline',
        label: t('ctx.freshPrevCold'),
        tip: t('ctx.freshTipPrevCold'),
        replyTimeStr,
        ageStr
      };
    }

    const cf = lc.cacheFreshness;
    const classifyKeep = (keep) => {
      if (keep >= 0.7) return { cls: 'ok', label: t('ctx.freshHot') };
      if (keep >= 0.3) return { cls: 'warn', label: t('ctx.freshWarn') };
      return { cls: 'bad', label: t('ctx.freshCold') };
    };

    const findBucketIdx = (buckets) => {
      if (!Array.isArray(buckets) || buckets.length === 0) return -1;
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        if (b.maxSec === null || b.maxSec === undefined || elapsedSec <= b.maxSec) return i;
      }
      return buckets.length - 1;
    };

    const resolveFromCurve = (curve, scopeLabel, windowHours, totalSamples) => {
      if (!Array.isArray(curve) || !curve.length || totalSamples <= 0) return null;
      const idx = findBucketIdx(curve);
      if (idx < 0) return null;
      const b = curve[idx];

      // 1. Direct bucket observation (>= 3 turns)
      if (b.turns >= 3 && b.keepRate !== null) {
        const st = classifyKeep(b.keepRate);
        return {
          ...st,
          tip: t('ctx.freshTipEmpirical', {
            hours: windowHours,
            scope: scopeLabel,
            total: totalSamples,
            bucket: b.key,
            n: b.turns,
            keep: Math.round(b.keepRate * 100),
            hit: b.weightedHitRatio != null ? Math.round(b.weightedHitRatio * 100) : Math.round(b.keepRate * 100)
          })
        };
      }

      // 2. Monotonic neighbor inference:
      //    (a) If a LONGER idle bucket has >=3 turns and keepRate >= 0.7, shorter gap is also warm.
      for (let j = idx + 1; j < curve.length; j++) {
        if (curve[j].turns >= 3 && curve[j].keepRate !== null && curve[j].keepRate >= 0.7) {
          const st = classifyKeep(curve[j].keepRate);
          return {
            ...st,
            tip: t('ctx.freshTipNeighbor', {
              hours: windowHours,
              scope: scopeLabel,
              total: totalSamples,
              bucket: b.key,
              refBucket: curve[j].key,
              keep: Math.round(curve[j].keepRate * 100)
            })
          };
        }
      }
      //    (b) If a SHORTER idle bucket has >=3 turns and keepRate < 0.3, longer gap is likely expired.
      for (let j = idx - 1; j >= 0; j--) {
        if (curve[j].turns >= 3 && curve[j].keepRate !== null && curve[j].keepRate < 0.3) {
          const st = classifyKeep(curve[j].keepRate);
          return {
            ...st,
            tip: t('ctx.freshTipNeighbor', {
              hours: windowHours,
              scope: scopeLabel,
              total: totalSamples,
              bucket: b.key,
              refBucket: curve[j].key,
              keep: Math.round(curve[j].keepRate * 100)
            })
          };
        }
      }

      // 3. Small-sample direct observation (1-2 turns)
      if (b.turns > 0 && b.keepRate !== null) {
        const st = classifyKeep(b.keepRate);
        return {
          ...st,
          tip: t('ctx.freshTipEmpirical', {
            hours: windowHours,
            scope: scopeLabel,
            total: totalSamples,
            bucket: b.key,
            n: b.turns,
            keep: Math.round(b.keepRate * 100),
            hit: b.weightedHitRatio != null ? Math.round(b.weightedHitRatio * 100) : Math.round(b.keepRate * 100)
          })
        };
      }
      return null;
    };

    if (cf) {
      const modelScope = cf.scope === 'model' ? (lc.modelId || lc.displayName) : t('ctx.freshScopeAll');
      const hitModel = resolveFromCurve(cf.buckets, modelScope, cf.windowHours || 5, cf.totalSamples || 0);
      if (hitModel) return { ...hitModel, replyTimeStr, ageStr };
      if (cf.scope === 'model' && cf.allModels) {
        const hitAll = resolveFromCurve(
          cf.allModels.buckets,
          t('ctx.freshScopeAll'),
          cf.allModels.windowHours || 5,
          cf.allModels.totalSamples || 0
        );
        if (hitAll) return { ...hitAll, replyTimeStr, ageStr };
      }
    }

    const prior =
      elapsedSec < 300
        ? { cls: 'ok', label: t('ctx.freshHot') }
        : elapsedSec < 900
          ? { cls: 'warn', label: t('ctx.freshWarn') }
          : { cls: 'bad', label: t('ctx.freshCold') };
    return {
      ...prior,
      tip: t('ctx.freshTipPrior', { hours: cf?.windowHours || 5 }),
      replyTimeStr,
      ageStr
    };
  }

  function getInheritableResetAt(pool, windowType, targetAccountId = null) {
    let summaries = Array.isArray(state.quotaData?.summaries) ? state.quotaData.summaries : [];
    if (
      Array.isArray(state.quotaData?.byAccount) &&
      targetAccountId &&
      targetAccountId !== 'all'
    ) {
      const entry = state.quotaData.byAccount.find((e) => e.account?.id === targetAccountId);
      summaries = Array.isArray(entry?.summaries) ? entry.summaries : [];
    } else if (
      targetAccountId &&
      targetAccountId !== 'all' &&
      state.quotaData?.accountId &&
      state.quotaData.accountId !== 'all' &&
      targetAccountId !== state.quotaData.accountId
    ) {
      return null;
    }
    const match = summaries.find((s) => s.pool === pool && s.windowType === windowType);
    if (!match) return null;
    const candidate = match.inheritableResetAt ?? match.latestAnchor?.resetAt ?? match.latestAnchor?.reset_at ?? null;
    if (candidate != null && Number.isFinite(Number(candidate)) && Number(candidate) > Date.now()) {
      return Number(candidate);
    }
    return null;
  }

  function toDatetimeLocalValue(ms = Date.now()) {
    const d = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  const ACCOUNT_PALETTE = [
    '#5b9cf6',
    '#4eb88e',
    '#e8a84a',
    '#a78bfa',
    '#ec4899',
    '#14b8a6',
    '#f97316',
    '#e06363'
  ];

  function safeColor(c) {
    return /^#[0-9a-fA-F]{6}$/.test(String(c || '').trim()) ? String(c).trim() : ACCOUNT_PALETTE[0];
  }

  function pickUnusedAccountColor(accounts = state.accountsState?.accounts) {
    const list = Array.isArray(accounts) ? accounts : [];
    const allUsed = new Set();
    const activeCounts = new Map();
    for (const hex of ACCOUNT_PALETTE) activeCounts.set(hex.toLowerCase(), 0);
    for (const a of list) {
      const c = String(a?.color || '').trim().toLowerCase();
      if (!c) continue;
      allUsed.add(c);
      if (a?.archivedAt == null) {
        if (activeCounts.has(c)) activeCounts.set(c, activeCounts.get(c) + 1);
      }
    }
    for (const hex of ACCOUNT_PALETTE) {
      if (!allUsed.has(hex.toLowerCase())) return hex;
    }
    for (const hex of ACCOUNT_PALETTE) {
      if ((activeCounts.get(hex.toLowerCase()) || 0) === 0) return hex;
    }
    let best = ACCOUNT_PALETTE[0];
    let bestCnt = Infinity;
    for (const hex of ACCOUNT_PALETTE) {
      const cnt = activeCounts.get(hex.toLowerCase()) || 0;
      if (cnt < bestCnt) {
        bestCnt = cnt;
        best = hex;
      }
    }
    return best;
  }

  function isMultiAccountActive() {
    return Boolean(state.accountsState?.multiAccountActive);
  }

  function getActiveAccountsList() {
    const list = state.accountsState?.activeAccounts;
    return Array.isArray(list) ? list : [];
  }

  function getAccountById(id) {
    const list = state.accountsState?.accounts;
    if (!Array.isArray(list)) return null;
    return list.find((a) => a.id === id) || null;
  }

  function getAccountDisplayName(id) {
    if (!id || id === 'all') return t('accounts.allAccounts');
    if (id === 'unattributed') return t('accounts.unattributed');
    const acc = getAccountById(id);
    return acc ? acc.name : id;
  }

  function getDefaultQuotaFormAccountId() {
    if (!isMultiAccountActive()) return 'default';
    if (state.accountId && state.accountId !== 'all') {
      const acc = getAccountById(state.accountId);
      if (acc) return acc.id;
    }
    const active = state.accountsState?.activeAccounts || [];
    const cliAct = state.accountsState?.activeBySource?.cli;
    if (cliAct && active.some((a) => a.id === cliAct)) return cliAct;
    const deskAct = state.accountsState?.activeBySource?.desktop;
    if (deskAct && active.some((a) => a.id === deskAct)) return deskAct;
    return active[0]?.id || 'default';
  }

  function getAutoQuotaTargetAccountId() {
    if (!isMultiAccountActive()) return 'default';
    const cfg = state.config.autoQuota || DEFAULT_CONFIG.autoQuota;
    if (cfg.accountMode === 'fixed' && cfg.accountId && getAccountById(cfg.accountId)) {
      return cfg.accountId;
    }
    const cliAct = state.accountsState?.activeBySource?.cli;
    if (cliAct && getAccountById(cliAct)) return cliAct;
    const gateTarget = state.autoQuota.data?.gate?.targetAccountId;
    if (gateTarget && getAccountById(gateTarget)) return gateTarget;
    return 'default';
  }

  function getAutoQuotaLastSyncAtForTarget(st, targetAccId) {
    if (!st) return null;
    if (!isMultiAccountActive()) return st.lastSyncAt || null;
    const byAcc = st.lastSyncAtByAccount;
    if (byAcc && typeof byAcc === 'object' && targetAccId && Number(byAcc[targetAccId]) > 0) {
      return Number(byAcc[targetAccId]);
    }
    if (
      st.lastSyncAt &&
      ((!st.lastAccountId && (!targetAccId || targetAccId === 'default')) || st.lastAccountId === targetAccId)
    ) {
      return st.lastSyncAt;
    }
    return null;
  }

  function resolveAutoFollowAccountOnSwitch(prevSt, nextSt, currentViewId, switchScope = null) {
    if (!prevSt || !prevSt.multiAccountActive || !nextSt || !nextSt.multiAccountActive) {
      return null;
    }
    if (!currentViewId || currentViewId === 'all') {
      return null;
    }
    const prevCli = prevSt.activeBySource?.cli || 'default';
    const prevDesk = prevSt.activeBySource?.desktop || 'default';
    const nextCli = nextSt.activeBySource?.cli || 'default';
    const nextDesk = nextSt.activeBySource?.desktop || 'default';
    const existsInNext = (id) =>
      Boolean(id) && Array.isArray(nextSt.accounts) && nextSt.accounts.some((a) => a.id === id);

    if (switchScope === 'cli') {
      return currentViewId === prevCli && nextCli !== prevCli && existsInNext(nextCli) ? nextCli : null;
    }
    if (switchScope === 'desktop') {
      return currentViewId === prevDesk && nextDesk !== prevDesk && existsInNext(nextDesk) ? nextDesk : null;
    }
    if (currentViewId === prevCli && nextCli !== prevCli && existsInNext(nextCli)) {
      return nextCli;
    }
    if (currentViewId === prevDesk && nextDesk !== prevDesk && existsInNext(nextDesk)) {
      return nextDesk;
    }
    return null;
  }

  function reconcileSelectedAccount() {
    const st = state.accountsState;
    if (!st || !st.multiAccountActive) {
      state.accountId = 'all';
      return;
    }
    if (!state.userChangedAccount && !state.uiStateLoaded && state.config?.defaultAccountId) {
      state.accountId = state.config.defaultAccountId;
    }
    if (state.accountId !== 'all') {
      const exists = Array.isArray(st.accounts) && st.accounts.some((a) => a.id === state.accountId);
      if (!exists) state.accountId = 'all';
    }
    // Keep quota form account valid
    if (!state.quotaForm.accountId || !getAccountById(state.quotaForm.accountId)) {
      state.quotaForm.accountId = getDefaultQuotaFormAccountId();
    }
  }

  function fmtLocalDateStr(d) {
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function workspaceParts(p) {
    const path = String(p).replaceAll('\\', '/');
    const fileUri = /^file:\/\//i.test(path);
    const parts = (fileUri ? path.slice(7) : path).replace(/\/+$/, '').split('/');
    if (!fileUri) return parts;
    // Split before decoding so an escaped slash stays in its original segment.
    const decoded = parts.map((part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
    if (!decoded[0] && /^[A-Za-z]:$/.test(decoded[1])) decoded.shift();
    else if (decoded[0] && !/^[A-Za-z]:$/.test(decoded[0])) decoded[0] = '//' + decoded[0];
    return decoded;
  }

  function baseName(p) {
    if (!p || p === '(unknown)') return t('common.unknownWorkspace');
    return workspaceParts(p).at(-1) || '/';
  }

  function workspaceParent(p) {
    const parent = workspaceParts(p).slice(0, -1).join('/')
      .replace(/^\/?(?:[A-Za-z]:\/)?(?:Users|home)\/[^/]+(?=\/|$)/, '~');
    const parts = parent.replace(/^\/\//, '').split('/');
    if (parts.length <= 3 && parent.length <= 26) return parent;
    const tail = parts.slice(-2).join('/');
    return tail.length <= 24 ? '…/' + tail : '…/' + parts.at(-1).slice(-22);
  }

  function poolLabel(pool) {
    if (pool === 'gemini' || pool === 'argon') return 'Gemini';
    if (pool === '3p') return 'Third-Party';
    return pool || t('common.unknownPool');
  }

  function sourceLabel(src) {
    if (src === 'desktop') return t('source.desktop');
    if (src === 'cli') return t('source.cli');
    return src || t('common.unknown');
  }

  function pricingSourceLabel(src) {
    if (src === 'default' || src === 'remote' || src === 'override' || src === 'unpriced') {
      return t(`pricingSrc.${src}`);
    }
    return src || t('pricingSrc.default');
  }

  function shortModelName(canonicalId) {
    const id = String(canonicalId || '').trim();
    const map = {
      'gemini-4-neon': 'Neon',
      'gemini-4-hydrogen': 'Hydrogen',
      'gemini-4-helium': 'Helium',
      'gemini-helium': 'Helium',
      'gemini-4-carbon': 'Carbon',
      'gemini-4-argon': 'Argon',
      'gemini-3.8-flash': '3.8 Flash',
      'gemini-3.5-flash-lite': '3.5 Lite',
      'claude-opus-5-5': 'Opus 5.5',
      'claude-sonnet-5-5': 'Sonnet 5.5',
      'gpt-oss-120b': 'GPT-OSS'
    };
    if (map[id]) return map[id];
    return id.replace(/^(?:gemini|claude)-/, '');
  }

  function factorsToSubsetKey(factors) {
    const parts = [];
    if (factors?.M) parts.push('M');
    if (factors?.C) parts.push('C');
    if (factors?.O) parts.push('O');
    return parts.length ? parts.join('+') : 'base';
  }

  function subsetKeyToFactors(key) {
    const parts = new Set(String(key || 'base').split('+'));
    return {
      M: parts.has('M'),
      C: parts.has('C'),
      O: parts.has('O')
    };
  }

  function calibSubsetLabel(subsetKey) {
    const map = {
      base: 'quota.subsetBase',
      M: 'quota.subsetM',
      C: 'quota.subsetC',
      O: 'quota.subsetO',
      'M+C': 'quota.subsetMC',
      'M+O': 'quota.subsetMO',
      'C+O': 'quota.subsetCO',
      'M+C+O': 'quota.subsetMCO'
    };
    return t(map[subsetKey] || 'quota.subsetBase');
  }

  function calibSubsetShort(subsetKey) {
    return !subsetKey || subsetKey === 'base' ? t('quota.subsetBase') : String(subsetKey);
  }

  function fmtMultWithSe(p) {
    const v = num(p?.value, 1).toFixed(2);
    if (p?.se != null && Number.isFinite(Number(p.se))) {
      return `${v}±${num(p.se).toFixed(2)}×`;
    }
    return `${v}×`;
  }

  function getFormCapturedAtMs(f = state.quotaForm) {
    if (f?.captureOffsetMin === 'custom' && f?.customCaptureAt) {
      const ts = Date.parse(f.customCaptureAt);
      if (!Number.isNaN(ts)) return Math.round(ts);
    } else if (typeof f?.captureOffsetMin === 'number' && f.captureOffsetMin < 0) {
      return Math.round(Date.now() + f.captureOffsetMin * 60000);
    }
    return Date.now();
  }

  function parseResetInput(raw, baseCapturedAt = Date.now(), windowType = '7d') {
    const text = String(raw || '').trim();
    if (!text) return { ok: true, ts: null, precisionMs: null, resetLo: null, resetHi: null, preview: '' };

    const DAY_MS = 86400 * 1000;
    const HOUR_MS = 3600 * 1000;
    const REL_MIN_MS = 5 * 60 * 1000;
    const MIN_MS = 60 * 1000;
    const SEC_MS = 1000;

    const baseMs = Number.isFinite(Number(baseCapturedAt)) ? Number(baseCapturedAt) : Date.now();
    const wt = windowType === '5h' ? '5h' : '7d';
    const winMs = wt === '5h' ? 5 * HOUR_MS : 7 * DAY_MS;
    const valTol = wt === '5h' ? 30 * MIN_MS : 90 * MIN_MS;

    function computeBounds(roundedTs, precisionMs) {
      if (precisionMs >= DAY_MS) return { lo: roundedTs - 12 * HOUR_MS, hi: roundedTs + 24 * HOUR_MS };
      if (precisionMs >= HOUR_MS) return { lo: roundedTs - 30 * MIN_MS, hi: roundedTs + 60 * MIN_MS };
      if (precisionMs >= REL_MIN_MS) return { lo: roundedTs - 5 * MIN_MS, hi: roundedTs + 5 * MIN_MS };
      if (precisionMs >= MIN_MS) return { lo: roundedTs - 90 * SEC_MS, hi: roundedTs + 90 * SEC_MS };
      return { lo: roundedTs - 5 * SEC_MS, hi: roundedTs + 5 * SEC_MS };
    }

    function finalize(ts, precisionMs) {
      const roundedTs = Math.round(ts);
      const effectiveTol = precisionMs >= DAY_MS && wt === '7d' ? 12 * HOUR_MS : valTol;
      const bounds = computeBounds(roundedTs, precisionMs);
      if (roundedTs < baseMs - effectiveTol || roundedTs > baseMs + winMs + effectiveTol) {
        return {
          ok: false,
          ts: roundedTs,
          precisionMs,
          resetLo: bounds.lo,
          resetHi: bounds.hi,
          preview: t('quota.resetOutOfWindow', { wt }),
        };
      }
      const cycleStart = roundedTs - winMs;
      const precTag =
        precisionMs >= DAY_MS
          ? ' (±1d)'
          : precisionMs >= HOUR_MS
            ? t('quota.resetPrecHour')
            : '';
      return {
        ok: true,
        ts: roundedTs,
        precisionMs,
        resetLo: bounds.lo,
        resetHi: bounds.hi,
        cycleStart,
        preview: t('quota.resetPreviewCycle', {
          time: fmtTimeShort(roundedTs),
          prec: precTag,
          start: fmtTimeShort(cycleStart),
          end: fmtTimeShort(roundedTs),
        }),
      };
    }

    const stripped = text.replace(/^(?:in|after|还有|约)\s*/i, '').trim();

    // Relative duration (English & Chinese): e.g. "5d", "6d 23h", "5天3小时", "3h20m", "45m"
    const durRe =
      /^(?:(\d+(?:\.\d+)?)\s*(?:d(?:ays?)?|天|日))?\s*(?:(\d+(?:\.\d+)?)\s*(?:h(?:rs?|ours?)?|小时|时))?\s*(?:(\d+(?:\.\d+)?)\s*(?:m(?:ins?|inutes?)?|分钟|分))?\s*(?:(\d+(?:\.\d+)?)\s*(?:s(?:ecs?|econds?)?|秒))?$/i;
    const m = stripped.match(durRe);
    if (m && (m[1] || m[2] || m[3] || m[4])) {
      const ms =
        (num(m[1], 0) * 86400 +
          num(m[2], 0) * 3600 +
          num(m[3], 0) * 60 +
          num(m[4], 0)) *
        1000;
      if (ms > 0) {
        // Day-only -> DAY_MS; hour-only -> HOUR_MS; relative minute -> REL_MIN_MS (5m jitter band); second -> SEC_MS
        const precisionMs = m[4]
          ? SEC_MS
          : m[3]
            ? REL_MIN_MS
            : m[2]
              ? HOUR_MS
              : DAY_MS;
        return finalize(baseMs + ms, precisionMs);
      }
    }

    // Local HH:MM anchored to baseCapturedAt
    const hm = stripped.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (hm) {
      const hh = Number(hm[1]);
      const mm = Number(hm[2]);
      const ss = hm[3] ? Number(hm[3]) : 0;
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59) {
        const d = new Date(baseMs);
        d.setHours(hh, mm, ss, 0);
        if (d.getTime() <= baseMs) d.setDate(d.getDate() + 1);
        return finalize(d.getTime(), hm[3] ? SEC_MS : MIN_MS);
      }
    }

    // Local MM-DD HH:MM or MM/DD HH:MM with year-rollover inference against [baseMs, baseMs + winMs]
    const mdhm = stripped.match(/^(\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (mdhm) {
      const mo = Number(mdhm[1]);
      const day = Number(mdhm[2]);
      const hh = Number(mdhm[3]);
      const mm = Number(mdhm[4]);
      const ss = mdhm[5] ? Number(mdhm[5]) : 0;
      if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31 && hh <= 23 && mm <= 59 && ss <= 59) {
        const baseYear = new Date(baseMs).getFullYear();
        const years = [baseYear, baseYear + 1, baseYear - 1];
        let chosen = null;
        let fallbackFuture = null;
        for (const yr of years) {
          const d = new Date(yr, mo - 1, day, hh, mm, ss, 0);
          if (d.getMonth() !== mo - 1 || d.getDate() !== day) continue;
          const ts = d.getTime();
          if (ts >= baseMs - valTol && ts <= baseMs + winMs + valTol) {
            chosen = ts;
            break;
          }
          if (ts >= baseMs && (fallbackFuture === null || ts < fallbackFuture)) {
            fallbackFuture = ts;
          }
        }
        const finalTs = chosen ?? fallbackFuture ?? new Date(baseYear, mo - 1, day, hh, mm, ss, 0).getTime();
        return finalize(finalTs, mdhm[5] ? SEC_MS : MIN_MS);
      }
    }

    // Local YYYY-MM-DD HH:MM(:SS)
    const ymdhm = stripped.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (ymdhm) {
      const yr = Number(ymdhm[1]);
      const mo = Number(ymdhm[2]);
      const day = Number(ymdhm[3]);
      const hh = Number(ymdhm[4]);
      const mm = Number(ymdhm[5]);
      const ss = ymdhm[6] ? Number(ymdhm[6]) : 0;
      if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31 && hh <= 23 && mm <= 59 && ss <= 59) {
        const d = new Date(yr, mo - 1, day, hh, mm, ss, 0);
        if (d.getMonth() === mo - 1 && d.getDate() === day) {
          return finalize(d.getTime(), ymdhm[6] ? SEC_MS : MIN_MS);
        }
      }
    }

    // Only delegate explicit full date-time strings (ISO-8601 with time or RFC2822 with month name) to Date.parse
    // so bare numbers like "12" or date-only "2026-11-28" don't silently parse as year 2001 or UTC midnight (M5).
    const looksLikeFullDateTime =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(stripped) ||
      /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec).*\d{1,2}:\d{2}/i.test(stripped);
    if (looksLikeFullDateTime) {
      const parsed = Date.parse(stripped);
      if (!Number.isNaN(parsed)) {
        return finalize(parsed, SEC_MS);
      }
    }

    return { ok: false, ts: null, precisionMs: null, resetLo: null, resetHi: null, preview: t('quota.resetBad') };
  }

  return {
    downloadTextBlob,
    copyTextToClipboard,
    esc,
    helpTip,
    num,
    clamp,
    fmtTokens,
    fmtUsd,
    fmtPct,
    fmtPctDirect,
    fmtDurationMs,
    fmtRelTime,
    fmtTimeShort,
    fmtResetClock,
    fmtTimeHms,
    fmtElapsedAge,
    fmtLatencyMs,
    fmtTps,
    evaluateLiveCacheFreshness,
    getInheritableResetAt,
    toDatetimeLocalValue,
    ACCOUNT_PALETTE,
    safeColor,
    pickUnusedAccountColor,
    isMultiAccountActive,
    getActiveAccountsList,
    getAccountById,
    getAccountDisplayName,
    getDefaultQuotaFormAccountId,
    getAutoQuotaTargetAccountId,
    getAutoQuotaLastSyncAtForTarget,
    resolveAutoFollowAccountOnSwitch,
    reconcileSelectedAccount,
    fmtLocalDateStr,
    baseName,
    workspaceParent,
    poolLabel,
    sourceLabel,
    pricingSourceLabel,
    shortModelName,
    factorsToSubsetKey,
    subsetKeyToFactors,
    calibSubsetLabel,
    calibSubsetShort,
    fmtMultWithSe,
    getFormCapturedAtMs,
    parseResetInput,
  };
}

  M.format = { createFormatHelpers, downloadTextBlob, copyTextToClipboard };
})();
