(function () {
  'use strict';

  const M = window.__AGY_LENS_MODULES__ || {};
  const { createI18n } = M.i18n;
  const { createFormatHelpers } = M.format;
  const { createApiClient } = M.apiClient || {};
  const {
    OBS_MATRIX_METRIC_IDS,
    DEFAULT_OBS_GAP_BREAKPOINTS,
    OBS_GAP_PRESETS,
    createObservatoryUi,
  } = M.observatory;
  const { createQuotaUi } = M.quotaUi;
  const { createAnalyticsUi } = M.analyticsUi;
  const { createMiniUi } = M.miniUi || {};
  const { createSettingsUi } = M.settingsUi;

  // =========================================================================
  // 1. Theme Sync (mirrors swarm_board preload.js luminance probing + reload resilience)
  // =========================================================================
  const HOST_THEME_CACHE_KEY = 'agy-lens-host-theme-cache-v1';
  const USER_THEME_MODE_CACHE_KEY = 'agy-lens-theme-mode-v1';
  let _cachedHostTheme = null;
  let _stateReady = false;

  function readCachedHostThemePayload() {
    try {
      const raw = window.sessionStorage?.getItem(HOST_THEME_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeCachedHostThemePayload(vars, theme) {
    try {
      const prev = readCachedHostThemePayload() || {};
      const next = {
        vars: vars && typeof vars === 'object' ? { ...(prev.vars || {}), ...vars } : prev.vars || null,
        theme: theme === 'dark' || theme === 'light' ? theme : prev.theme || null,
      };
      window.sessionStorage?.setItem(HOST_THEME_CACHE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors in restricted webviews
    }
  }

  function readCachedUserThemeMode() {
    try {
      const m = window.localStorage?.getItem(USER_THEME_MODE_CACHE_KEY);
      return m === 'light' || m === 'dark' || m === 'auto' ? m : null;
    } catch {
      return null;
    }
  }

  function writeCachedUserThemeMode(mode) {
    try {
      if (mode === 'light' || mode === 'dark' || mode === 'auto') {
        window.localStorage?.setItem(USER_THEME_MODE_CACHE_KEY, mode);
      }
    } catch {
      // ignore
    }
  }

  // Restore cached host CSS variables on inner iframe reload (e.g. window.location.reload())
  // because Antigravity host only posts `theme-change` on initial mount, not inner reload.
  (function restoreThemeBeforeFirstPaint() {
    const root = document.documentElement;
    const isStandaloneHost = typeof window.__AGY_LENS_SET_THEME__ === 'function';
    if (!isStandaloneHost) {
      const cachedHost = readCachedHostThemePayload();
      if (cachedHost?.theme === 'dark' || cachedHost?.theme === 'light') {
        _cachedHostTheme = cachedHost.theme;
      }
      const hasHostBg = Boolean(root.style.getPropertyValue('--background').trim());
      if (!hasHostBg && cachedHost?.vars && typeof cachedHost.vars === 'object') {
        for (const [k, v] of Object.entries(cachedHost.vars)) {
          if (typeof k === 'string' && k.startsWith('--') && typeof v === 'string' && v) {
            root.style.setProperty(k, v);
          }
        }
      }
      if (!hasHostBg && _cachedHostTheme) {
        root.dataset.theme = _cachedHostTheme;
      }
    }
    const urlTheme = (() => {
      try {
        const qp = new URLSearchParams(window.location.search).get('theme');
        return qp === 'dark' || qp === 'light' ? qp : null;
      } catch {
        return null;
      }
    })();
    if (urlTheme) {
      root.dataset.themeOverride = urlTheme;
      root.dataset.theme = urlTheme;
      return;
    }
    const cachedUserMode = readCachedUserThemeMode();
    if (cachedUserMode === 'dark' || cachedUserMode === 'light') {
      root.dataset.themeOverride = cachedUserMode;
      root.dataset.theme = cachedUserMode;
    }
  })();

  // Capture future `theme-change` messages from Antigravity host so reloads stay in sync.
  window.addEventListener('message', (event) => {
    if (event?.data?.type === 'theme-change' && event.data?.payload?.cssVariables) {
      writeCachedHostThemePayload(event.data.payload.cssVariables, null);
    }
  });

  function probeBackgroundLuminanceTheme() {
    const root = document.documentElement;
    const rawBg = root.style.getPropertyValue('--background').trim();
    if (!rawBg && typeof window.__AGY_LENS_SET_THEME__ !== 'function') {
      return null;
    }
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    root.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return null;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return lum < 0.5 ? 'dark' : 'light';
  }

  function syncTheme() {
    const root = document.documentElement;
    const detected = probeBackgroundLuminanceTheme();
    if (detected) {
      _cachedHostTheme = detected;
      if (typeof window.__AGY_LENS_SET_THEME__ !== 'function') {
        // Also snapshot inline host CSS variables if preload.js applied them before our listener attached.
        const snapVars = {};
        for (const k of [
          '--background',
          '--card',
          '--secondary',
          '--muted',
          '--foreground',
          '--secondary-foreground',
          '--muted-foreground',
          '--border',
          '--card-border',
          '--primary',
          '--primary-foreground',
          '--error',
        ]) {
          const val = root.style.getPropertyValue(k).trim();
          if (val) snapVars[k] = val;
        }
        writeCachedHostThemePayload(Object.keys(snapVars).length ? snapVars : null, detected);
      }
      if (_stateReady) {
        state.hostTheme = detected;
      }
    }
    // Never overwrite manual light/dark override!
    const override = root.dataset.themeOverride;
    if (override === 'dark' || override === 'light') {
      if (root.dataset.theme !== override) {
        root.dataset.theme = override;
      }
      return;
    }
    const effective =
      detected ||
      _cachedHostTheme ||
      (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    if (root.dataset.theme !== effective) {
      root.dataset.theme = effective;
    }
  }
  syncTheme();
  new MutationObserver(() => syncTheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // =========================================================================
  // 2. Host Sidecar & Pluggable REST Helpers (apiRequest transport layer)
  // =========================================================================
  const apiClient = typeof createApiClient === 'function'
    ? createApiClient()
    : {
        apiRequest: (path, options) => {
          if (window.sidecar && typeof window.sidecar.fetch === 'function') {
            return window.sidecar.fetch(path, options);
          }
          const rel = typeof path === 'string' && path.startsWith('/') ? '.' + path : path;
          return fetch(rel, options);
        },
        getJson: async (path) => {
          const res = await apiRequest(path, { method: 'GET' });
          if (!res.ok) throw new Error(`${path}: ${res.status}`);
          return res.json();
        },
        postJson: async (path, body) => {
          const res = await apiRequest(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          });
          if (!res.ok) throw new Error(`${path}: ${res.status}`);
          return res.json();
        },
        patchJson: async (path, body) => {
          const res = await apiRequest(path, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          });
          if (!res.ok) throw new Error(`${path}: ${res.status}`);
          return res.json();
        },
      };

  const { apiRequest, getJson, postJson: rawPostJson, patchJson: rawPatchJson } = apiClient;

  // Cross-session peer notification channel (instant sync across multiple conversation iframes & pop-out).
  const SYNC_CHANNEL_NAME = 'agy-lens-sync-v1';
  const SYNC_PING_STORAGE_KEY = 'agy-lens-sync-ping-v1';
  const SYNC_TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let _syncChannel = null;
  try {
    if (typeof BroadcastChannel === 'function') {
      _syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
    }
  } catch {
    _syncChannel = null;
  }

  function notifyPeerTabs(path = '') {
    const payload = { tabId: SYNC_TAB_ID, path: String(path || ''), ts: Date.now() };
    try {
      _syncChannel?.postMessage(payload);
    } catch {
      // ignore channel errors in restricted webviews
    }
    try {
      window.localStorage?.setItem(SYNC_PING_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage quota/privacy errors
    }
  }

  async function postJson(path, body) {
    const res = await rawPostJson(path, body);
    if (typeof path === 'string' && !path.includes('/preview')) {
      invalidateQuotaMutation(path, res);
      notifyPeerTabs(path);
    }
    return res;
  }

  async function patchJson(path, body) {
    const res = await rawPatchJson(path, body);
    notifyPeerTabs(path);
    return res;
  }

  function isStandaloneMode() {
    return Boolean(window.__AGY_LENS_STANDALONE__ || state.runtime?.mode === 'standalone');
  }

  function isReadOnlyMode() {
    return Boolean(state.runtime?.readOnly);
  }

  function resolveConversationId() {
    if (state.selectedConversationId) {
      return String(state.selectedConversationId);
    }
    if (window.sidecar && window.sidecar.conversationId) {
      return String(window.sidecar.conversationId);
    }
    try {
      return new URLSearchParams(window.location.search).get('conversationId') || '';
    } catch (_) {
      return '';
    }
  }

  // =========================================================================
  // 3. Query Param Helpers (Demo / Screenshot Overrides — Never Persisted)
  // =========================================================================
  const ALL_MODULE_IDS = [
    'live-context',
    'cache-diagnostics',
    'io-flow',
    'model-cost',
    'calendar-trends',
    'cache-observatory',
    'request-speed',
    'quota-budget'
  ];

  function normalizeLang(raw) {
    if (!raw) return null;
    const low = String(raw).trim().toLowerCase();
    if (low === 'en' || low === 'en-us' || low === 'english') return 'en';
    if (low === 'zh' || low === 'zh-cn' || low === 'zh_cn' || low === 'chinese') return 'zh-CN';
    return null;
  }

  function parseQueryOverrides() {
    const out = {
      lang: null,
      expandAll: false,
      expandSet: null,
      onlySet: null,
      openSettings: false,
      hideHeader: false,
      mode: null,
      layout: null,
      theme: null
    };
    try {
      const sp = new URLSearchParams(window.location.search);
      const qLang = normalizeLang(sp.get('lang'));
      if (qLang) out.lang = qLang;

      const qTheme = (sp.get('theme') || '').trim().toLowerCase();
      if (qTheme === 'dark' || qTheme === 'light') out.theme = qTheme;

      const qExpand = (sp.get('expand') || '').trim();
      if (qExpand === 'all') {
        out.expandAll = true;
      } else if (qExpand) {
        const parts = qExpand.split(',').map((s) => s.trim()).filter((s) => ALL_MODULE_IDS.includes(s));
        if (parts.length) out.expandSet = new Set(parts);
      }

      const qOnly = (sp.get('only') || '').trim();
      if (qOnly) {
        const parts = qOnly.split(',').map((s) => s.trim()).filter((s) => ALL_MODULE_IDS.includes(s));
        if (parts.length) out.onlySet = new Set(parts);
      }

      const qSet = (sp.get('openSettings') || '').trim().toLowerCase();
      if (qSet === '1' || qSet === 'true') out.openSettings = true;

      const qHide = (sp.get('hideHeader') || '').trim().toLowerCase();
      if (qHide === '1' || qHide === 'true') out.hideHeader = true;

      const qMode = (sp.get('mode') || '').trim().toLowerCase();
      if (qMode === 'mini' || qMode === 'rail' || qMode === 'standard') out.mode = qMode;

      const qLayout = (sp.get('layout') || '').trim().toLowerCase();
      if (qLayout === 'single') out.layout = 'single';

      const qPrev = (sp.get('previewBanners') || sp.get('previewAlerts') || '').trim().toLowerCase();
      if (qPrev === '1' || qPrev === 'true') out.previewBanners = true;
    } catch (_) {}
    return out;
  }


  // =========================================================================
  // 6. Default Config & Application State
  // =========================================================================

  const DEFAULT_CONFIG = {
    lang: 'zh-CN',
    modules: {
      'live-context': true,
      'cache-diagnostics': true,
      'io-flow': true,
      'model-cost': true,
      'calendar-trends': true,
      'cache-observatory': true,
      'request-speed': true,
      'quota-budget': true
    },
    moduleOrder: [...ALL_MODULE_IDS],
    expanded: {
      'live-context': true,
      'cache-diagnostics': false,
      'io-flow': false,
      'model-cost': false,
      'calendar-trends': false,
      'cache-observatory': false,
      'request-speed': false,
      'quota-budget': false
    },
    sources: { desktop: true, cli: true },
    refreshSec: 30,
    pricingAutoSync: false,
    quotaDisplayMode: 'remaining',
    tpsAggMode: 'weighted',
    defaultRange: '7d',
    defaultAccountId: 'all',
    quotaAnchorsByPool: {},
    quota5hRatioByPool: {},
    quotaCalibMode: 'auto',
    quotaManualFactors: { M: false, C: false, O: false },
    obsMatrixPrimary: 'weightedHit',
    obsMatrixSubMetrics: ['keepRate', 'avgCost'],
    obsGapBreakpointsSec: [...DEFAULT_OBS_GAP_BREAKPOINTS],
    updateMode: 'auto',
    dismissedUpdateVersion: '',
    seenOnboardingFeatures: [],
    switcherAutoCapture: true,
    autoQuota: {
      enabled: false,
      provider: 'agy_cli',
      intervalMinutes: 30,
      minTurns: 5,
      minSpendUsd: 3.0,
      minSpendUsd3p: 0.5,
      include5h: true,
      loginWatcherEnabled: false,
      externalSnapshotEnabled: false,
      accountMode: 'timeline',
      accountId: '',
      cliPath: ''
    }
  };

  const state = {
    booted: false,
    openDropdown: '',
    query: parseQueryOverrides(),
    localExpandedOverrides: new Map(), // temporary per-session expand override when ?expand is set
    config: structuredClone(DEFAULT_CONFIG),
    runningVersion: '',
    runtime: {
      mode: window.__AGY_LENS_STANDALONE__ ? 'standalone' : 'sidecar',
      readOnly: false,
      basePath: '/',
    },
    selectedConversationId: '',
    recentSessions: [],
    paths: {},
    pricingStatus: {},
    indexStatus: {},

    update: {
      data: null,
      lastFetchedAt: 0,
      popoverOpen: false,
      checking: false,
      applying: false,
      rollingBack: false,
      restartMsg: '',
      restartFallback: false,
      copyStatus: ''
    },

    autoQuota: {
      data: null,
      providersData: null,
      providersLoading: false,
      lastFetchedAt: 0,
      loading: false,
      probing: false,
      installing: false,
      updating: false,
      syncing: false,
      disclosureOpen: true,
      advancedOpen: false,
      msg: '',
      msgTone: '',
      copyStatus: '',
      bridgeCopyStatus: ''
    },

    cliWizard: {
      data: null,
      busy: false,
      pollTimer: null,
      copyStatus: '',
      msg: '',
      msgTone: ''
    },

    accountSwitcher: {
      data: null,
      busy: false,
      scope: '',
      linuxRestartServer: false,
      copyStatus: '',
      msg: '',
      msgTone: '',
      installModalOpen: false,
      modalMode: 'install',
      modalSlotId: '',
      modalSlotName: '',
      installBusy: false,
      installError: ''
    },

    onboarding: {
      open: false,
      showAll: false,
      busy: false,
      error: '',
      syncStatusReady: false,
      switcherStatusReady: false,
      draft: {},
      shownIds: []
    },

    configLoaded: false,
    userChangedRange: false,
    deviceScope: 'local_only',
    userChangedDeviceScope: false,
    workspaceFilter: '',
    rangeKey: '7d',
    customFrom: '',
    customTo: '',

    // Multi-account state
    accountsState: null,
    accountId: 'all',
    userChangedAccount: false,
    accFilterOpen: false,
    accSwitchOpen: false,
    accSwitchForm: {
      accountId: '',
      source: 'all',
      timeMode: 'now', // 'now' | 'custom'
      customAt: '',
      note: '',
      submitting: false,
      previewing: false,
      preview: null,
      detecting: false,
      detectResult: null,
      editingSwitchId: null,
      error: ''
    },
    switchProposals: {
      proposal: null,
      notice: null,
      latestIdentity: null,
      detectorState: 'NORMAL',
      lastFetchedAt: 0
    },
    lastDetectedIdentity: null,
    dismissedNoticeIds: new Set(),
    noticeBusy: false,
    proposalModal: {
      open: false,
      mode: 'pick', // 'pick' | 'create' | 'bind'
      accountId: '',
      source: 'all',
      candKey: '0',
      customAt: '',
      createName: '',
      createColor: '#4eb88e',
      createEmail: '',
      createTier: 'unknown',
      busy: false,
      error: ''
    },
    sessionAccMenuOpen: false,
    sessionAccTargetId: '',
    sessionAccSaving: false,
    sessionAccError: '',
    sessionSwitchTargetId: '',
    sessionSwitchPreview: null,
    quotaNearSwitchWarn: null,
    accSettings: {
      addOpen: false,
      addName: '',
      addEmail: '',
      addTier: 'unknown',
      addColor: '#4eb88e',
      addNote: '',
      renameDefaultTo: '',
      adding: false,
      probingIdentity: false,
      probeInfo: '',
      addNameVer: 0,
      addEmailVer: 0,
      addTierVer: 0,
      addSessionSeq: 0,
      pendingReprobe: null,
      editingId: null,
      editName: '',
      editEmail: '',
      editTier: 'unknown',
      editColor: '#5b9cf6',
      editNote: '',
      mergingId: null,
      mergeToId: 'default',
      mergeAnchorAction: 'reassign',
      busy: false,
      error: '',
      msg: ''
    },

    ioScope: 'session', // 'session' | 'analytics'
    modelSort: 'cost', // 'cost' | 'turns' | 'tokens' | 'cache'
    modelView: 'models', // 'models' | 'sessions' | 'workspaces'
    workspaceSort: 'cost',
    calMetric: 'cost', // 'cost' | 'tokens' | 'turns'
    calScope: 'today', // 'today' | 'week' | '30d' | 'all'
    twoColActive: false,
    singleColWide: false,
    singleColCardInnerW: 0,
    singleColWidthTier: 0,
    twoColUltraWide: false,
    pendingGridRelayout: false,
    pendingSettingsRerender: false,
    gridPointerDown: false,
    settingsPointerDown: false,
    uiStateLocalSeq: 0,
    localLayoutOverride: {
      enabled: null,
      abovePx: null,
    },

    ctxOpenCategories: new Set(),
    selectedDay: null, // { date, loading, error, data }

    // Cache Observatory UI state
    obsView: 'matrix', // 'matrix' (default) | 'timeline' | 'compare'
    obsModelFilter: 'all',
    obsScatterGran: 'all', // 'all' | '1h' | '5h' | '1d'
    obsScatterSliceKey: '',
    obsScatterComparePrev: false,
    obsTimeGran: 'auto', // 'auto' | '1h' | '5h' | '1d' | '7d'
    obsTimeZone: 'active', // 'active' (<=5m) | 'all'
    obsTimeMode: 'chart', // 'chart' | 'heatmap'
    obsSelectedSliceKey: '',
    obsComparePreset: 'auto', // 'auto' | 'latest_prev' | 'last24_prev3d' | 'recent3' | 'custom'
    obsCompareMetric: 'hitRate', // 'hitRate' (Keep %) | 'weightedHitRatio' (Token Hit %)
    obsCompareKeys: [],
    obsCompareCopyStatus: '', // '' | 'copied' | 'failed'
    obsCompareCopyTimer: null,
    obsAnomaliesOpen: false,
    obsWastedSessionsOpen: false,
    obsMetricMenuOpen: false,
    obsGapMenuOpen: false,
    obsGapDraft: '',
    obsGapError: '',
    obsPinnedCell: null, // { modelIdx, bucketKey } | null
    quotaPinnedPool: null, // 'gemini' | '3p' | null
    obsCopyStatus: '', // '' | 'copied' | 'failed'
    obsCopyTimer: null,

    // Request Log & Speed UI state
    reqSpeed: {
      tab: 'requests', // 'requests' | 'speed'
      periodGran: 'auto', // 'auto' | '1h' | '5h' | '1d' | '7d'
      model: 'all',
      sourceFilter: 'all', // 'all' | 'cli' | 'desktop'
      flag: 'all', // 'all' | 'cold' | 'slow'
      sort: 'time', // 'time' | 'cost' | 'ttft' | 'tps' | 'e2eTps' | 'tokens'
      dir: 'desc',
      page: 1,
      pageSize: 15,
      expandedKey: '',
      loading: false,
      error: '',
      data: null,
      reqSeq: 0
    },

    // Quota Calibration Lab & History UI state
    quotaFormOpen: null, // null = auto (collapsed when anchors exist or in overviewOnly), boolean = explicit
    quotaDetails: {},
    quotaAnchorWinFilter: 'all', // 'all' | '7d' | '5h'
    quotaEditingRatioPool: null, // 'gemini' | '3p' | null
    quotaEditingRatioDraft: '',
    quotaEditingRatioError: '',
    quotaEditingAnchorId: null,
    quotaEditingResetInput: '',
    quotaEditingOriginalText: '',
    quotaEditingError: '',
    quotaEditingSaving: false,

    session: null,
    sessionError: null,
    analytics: null,
    analyticsError: null,
    quotaData: null,
    quotaOverview: null,
    quotaError: null,
    globalResetUi: {
      formOpen: false,
      timeMode: 'now', // 'now' | 'custom'
      customAt: '',
      pool: 'gemini', // 'gemini' | '3p' | 'all'
      note: '',
      busy: false,
      error: '',
      msg: ''
    },

    quotaForm: {
      accountId: '',
      pool: 'gemini',
      windowType: '7d',
      remainingPct: '',
      resetInput: '',
      captureOffsetMin: 0, // 0 = now, -5, -15, or 'custom'
      customCaptureAt: '',
      note: '',
      submitting: false,
      error: ''
    },

    pricing: {
      expanded: false,
      loading: false,
      prefetching: false,
      data: null,
      error: '',
      syncing: false,
      syncMsg: '',
      editingId: null,
      draft: null
    },

    quotaEstimation: {
      loaded: false,
      loading: false,
      saving: false,
      error: '',
      data: {
        mode: 'hierarchical',
        useHistory: true,
        useCrossWindow: true,
        useCrossAccount: false,
        useTierPriors: true
      }
    },

    quotaPriors: {
      expanded: true,
      loading: false,
      prefetching: false,
      saving: false,
      syncing: false,
      data: null,
      drafts: {},
      msg: '',
      msgTone: '',
      error: ''
    },

    rebuilding: false,
    rebuildMsg: '',

    settingsOpen: false,
    refreshing: false,
    lastUpdatedAt: 0,
    lastHealthCheckAt: 0,
    staleAssetsSig: '',
    globalError: '',
    refreshTimer: null,
    freshnessTimer: null,
    syncHeartbeatTimer: null,
    pinnedHelpEl: null,

    uiState: {
      viewMode: 'standard',
      themeMode: 'auto',
      miniStatsScope: '5h',
      autoMiniEnabled: true,
      autoMiniBelowPx: 310,
      autoExpandEnabled: true,
      autoExpandAbovePx: 320,
      autoTwoColEnabled: true,
      autoTwoColAbovePx: 680,
      autoRailBelowPx: 210,
      miniModules: ['accountHeader', 'liveContextRing', 'cacheChart', 'quotaDualBars', 'recent5hHealth'],
      activeTab: 'overview',
      analyticsRange: '7d',
      selectedAccountFilter: 'all',
      collapsedSections: {}
    },
    syncedRevs: {
      config: -1,
      uiState: -1,
      accounts: -1,
      data: -1,
    },
    serverBootId: '',
    syncedDataBootId: '',
    pendingFullResync: false,
    pendingDataRefresh: false,
    uiStatePatching: false,
    lastRevSyncAt: 0,
    revSyncInflight: null,
    quotaOverviewInflight: null,
    autoCollapsedActive: false,
    hostTheme:
      _cachedHostTheme ||
      (document.documentElement.dataset.theme === 'dark'
        ? 'dark'
        : document.documentElement.dataset.theme === 'light'
          ? 'light'
          : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : 'light'),
    applyingThemeInternal: false,
    uiStateLoaded: false,
    uiStatePersistTimer: null,
    uiStatePendingPatch: null,
    uiStateRetryTimer: null,
    uiStateRetryCount: 0,
    uiStateFailedPatch: null,
    uiStateSaveError: '',
    viewportWidth: typeof window !== 'undefined' ? window.innerWidth || 0 : 0,
    narrowForcedStandard: false,
    wideAutoExpandedStandard: false,
    miniOverrideExit: false,
    miniCustomizeOpen: false,
    miniSummary: null,
    popout: {
      open: false,
      loading: false,
      saving: false,
      data: null,
      portDraft: '19415',
      readOnlyDraft: true,
      sshOpen: false,
      copyUrlStatus: '',
      copySshStatus: '',
      error: ''
    }
  };
  _stateReady = true;

  const LOADED_ASSET_SIG =
    typeof window.__AGY_LENS_ASSET_SIG__ === 'string' ? window.__AGY_LENS_ASSET_SIG__ : '';
  const LAST_AUTO_RELOAD_SIG_KEY = 'agyLensLastAutoReloadSig';

  function hasOpenInteractiveOverlay() {
    const activeTag = document.activeElement?.tagName;
    const isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
    return Boolean(
      isTyping ||
        state.settingsOpen ||
        state.accSwitchOpen ||
        state.accFilterOpen ||
        state.quotaFormOpen ||
        state.quotaEditingAnchorId != null ||
        state.quotaEditingRatioPool ||
        state.obsPinnedCell ||
        state.quotaPinnedPool ||
        state.update?.popoverOpen ||
        state.sessionAccMenuOpen ||
        state.proposalModal?.open ||
        state.globalResetUi?.formOpen ||
        state.popout?.open ||
        state.miniCustomizeOpen
    );
  }

  function handleServerAssetSig(nextSig, { forceAutoReload = false, allowAutoReload = false } = {}) {
    if (!LOADED_ASSET_SIG || !nextSig || nextSig === LOADED_ASSET_SIG) {
      return false;
    }
    const prevStale = state.staleAssetsSig;
    state.staleAssetsSig = nextSig;
    const isEditingOverlay = hasOpenInteractiveOverlay();
    const canAuto = !isEditingOverlay && (forceAutoReload || allowAutoReload);
    if (canAuto) {
      let lastSig = '';
      try {
        lastSig = window.sessionStorage?.getItem(LAST_AUTO_RELOAD_SIG_KEY) || '';
      } catch {
        // ignore storage errors in restricted webviews
      }
      if (lastSig !== nextSig) {
        try {
          window.sessionStorage?.setItem(LAST_AUTO_RELOAD_SIG_KEY, nextSig);
        } catch {
          // ignore
        }
        window.location.reload();
        return true;
      }
    }
    if (state.booted && prevStale !== nextSig) {
      renderUpdateUI();
      if (isMiniModeActive()) {
        const slot = dom.miniShell?.querySelector?.('[data-mini-stale-slot="1"]');
        if (slot) {
          slot.innerHTML = `<div class="mini-alert-bar" role="status" style="margin-bottom:4px">
            <span class="mini-alert-text truncate">${esc(t('update.assetsUpdatedBanner'))}</span>
            <button type="button" class="btn-xs primary" data-action="reload-page">${esc(t('update.reloadBtn'))}</button>
          </div>`;
        } else if (!state.miniCustomizeOpen) {
          renderMiniView();
        }
      }
    }
    return false;
  }

  // =========================================================================
  // 7. DOM References & Logo Fallback
  // =========================================================================
  const $ = (id) => document.getElementById(id);
  const dom = {
    loadingShell: $('loading-shell'),
    app: $('app'),
    stickyHeader: $('sticky-header'),
    brandLogoImg: $('brand-logo-img'),
    brandLogoFallback: $('brand-logo-fallback'),
    appTitle: $('app-title'),
    freshness: $('freshness'),
    freshnessText: $('freshness-text'),
    btnUpdatePill: $('btn-update-pill'),
    readonlyPill: $('readonly-pill'),
    btnThemeToggle: $('btn-theme-toggle'),
    btnMiniToggle: $('btn-mini-toggle'),
    btnPopout: $('btn-popout'),
    refreshSelectWrap: $('refresh-select-wrap'),
    btnRefresh: $('btn-refresh'),
    btnSettings: $('btn-settings'),
    miniShell: $('mini-shell'),
    mainContent: $('main-content'),
    accountBar: $('account-bar'),
    btnAccountFilter: $('btn-account-filter'),
    accountFilterDot: $('account-filter-dot'),
    accountFilterLabel: $('account-filter-label'),
    accountActiveSummary: $('account-active-summary'),
    btnAccountSwitch: $('btn-account-switch'),
    rangeBar: $('range-bar'),
    rangePills: $('range-pills'),
    workspaceFilter: $('workspace-filter'),
    customRangeRow: $('custom-range-row'),
    customFrom: $('custom-from'),
    customTo: $('custom-to'),
    btnApplyCustom: $('btn-apply-custom'),
    sourcesBadge: $('sources-badge'),
    updateBanner: $('update-banner'),
    onboardingBanner: $('onboarding-banner'),
    switchNoticeBanner: $('switch-notice-banner'),
    switchProposalBanner: $('switch-proposal-banner'),
    globalBanner: $('global-banner'),
    modulesGrid: $('modules-grid'),
    emptyModules: $('empty-modules'),
    emptyTitle: $('empty-title'),
    emptyDesc: $('empty-desc'),
    btnOpenSettingsEmpty: $('btn-open-settings-empty'),
    settingsBackdrop: $('settings-backdrop'),
    settingsDrawer: $('settings-drawer'),
    settingsTitle: $('settings-title'),
    btnCloseSettings: $('btn-close-settings'),
    settingsBody: $('settings-body'),
    chartTooltip: $('chart-tooltip'),
    obsCellPopover: $('obs-cell-popover'),
    quotaDetailPopover: $('quota-detail-popover'),
    updatePopover: $('update-popover'),
    accountSwitchPopover: $('account-switch-popover'),
    accountFilterMenu: $('account-filter-menu'),
    switchProposalBackdrop: $('switch-proposal-backdrop'),
    switchProposalModal: $('switch-proposal-modal'),
    popoutBackdrop: $('popout-backdrop'),
    popoutModal: $('popout-modal'),
    onboardingBackdrop: $('onboarding-backdrop'),
    onboardingModal: $('onboarding-modal'),
    switcherInstallBackdrop: $('switcher-install-backdrop'),
    switcherInstallModal: $('switcher-install-modal')
  };

  // Self-heal update DOM anchors in case an older cached index.html was loaded.
  if (!dom.btnUpdatePill) {
    const brand = document.querySelector('.brand');
    if (brand) {
      const btn = document.createElement('button');
      btn.id = 'btn-update-pill';
      btn.type = 'button';
      btn.className = 'update-pill hidden';
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-expanded', 'false');
      brand.appendChild(btn);
      dom.btnUpdatePill = btn;
    }
  }
  if (!dom.updateBanner) {
    const main = $('main-content');
    if (main) {
      const div = document.createElement('div');
      div.id = 'update-banner';
      div.className = 'banner update-banner hidden';
      div.setAttribute('role', 'status');
      main.prepend(div);
      dom.updateBanner = div;
    }
  }
  if (!dom.onboardingBanner) {
    const main = $('main-content');
    if (main) {
      const div = document.createElement('div');
      div.id = 'onboarding-banner';
      div.className = 'banner onboarding-banner hidden';
      div.setAttribute('role', 'status');
      if (dom.updateBanner && dom.updateBanner.parentNode === main) {
        dom.updateBanner.after(div);
      } else {
        main.prepend(div);
      }
      dom.onboardingBanner = div;
    }
  }
  if (!dom.onboardingBackdrop) {
    const div = document.createElement('div');
    div.id = 'onboarding-backdrop';
    div.className = 'modal-backdrop hidden';
    div.setAttribute('aria-hidden', 'true');
    document.body.appendChild(div);
    dom.onboardingBackdrop = div;
  }
  if (!dom.onboardingModal) {
    const div = document.createElement('div');
    div.id = 'onboarding-modal';
    div.className = 'modal-dialog onboarding-modal hidden';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-modal', 'true');
    div.setAttribute('aria-labelledby', 'onboarding-modal-title');
    div.setAttribute('tabindex', '-1');
    document.body.appendChild(div);
    dom.onboardingModal = div;
  }
  if (!dom.switcherInstallBackdrop) {
    const div = document.createElement('div');
    div.id = 'switcher-install-backdrop';
    div.className = 'modal-backdrop hidden';
    div.setAttribute('aria-hidden', 'true');
    document.body.appendChild(div);
    dom.switcherInstallBackdrop = div;
  }
  if (!dom.switcherInstallModal) {
    const div = document.createElement('div');
    div.id = 'switcher-install-modal';
    div.className = 'modal-dialog switcher-install-modal hidden';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-modal', 'true');
    div.setAttribute('aria-labelledby', 'switcher-install-modal-title');
    div.setAttribute('tabindex', '-1');
    document.body.appendChild(div);
    dom.switcherInstallModal = div;
  }
  if (!dom.switchNoticeBanner) {
    const main = $('main-content');
    if (main) {
      const div = document.createElement('div');
      div.id = 'switch-notice-banner';
      div.className = 'banner switch-notice-banner hidden';
      div.setAttribute('role', 'status');
      if (dom.updateBanner && dom.updateBanner.parentNode === main) {
        dom.updateBanner.after(div);
      } else {
        main.prepend(div);
      }
      dom.switchNoticeBanner = div;
    }
  }
  if (!dom.switchProposalBanner) {
    const main = $('main-content');
    if (main) {
      const div = document.createElement('div');
      div.id = 'switch-proposal-banner';
      div.className = 'banner switch-proposal-banner hidden';
      div.setAttribute('role', 'status');
      if (dom.switchNoticeBanner && dom.switchNoticeBanner.parentNode === main) {
        dom.switchNoticeBanner.after(div);
      } else {
        main.prepend(div);
      }
      dom.switchProposalBanner = div;
    }
  }
  if (!dom.switchProposalBackdrop) {
    const div = document.createElement('div');
    div.id = 'switch-proposal-backdrop';
    div.className = 'modal-backdrop hidden';
    div.setAttribute('aria-hidden', 'true');
    document.body.appendChild(div);
    dom.switchProposalBackdrop = div;
  }
  if (!dom.switchProposalModal) {
    const div = document.createElement('div');
    div.id = 'switch-proposal-modal';
    div.className = 'modal-dialog hidden';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-modal', 'true');
    div.setAttribute('aria-labelledby', 'switch-proposal-modal-title');
    div.tabIndex = -1;
    document.body.appendChild(div);
    dom.switchProposalModal = div;
  }
  if (!dom.quotaDetailPopover) {
    const div = document.createElement('div');
    div.id = 'quota-detail-popover';
    div.className = 'quota-detail-popover hidden';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-label', 'Quota details');
    document.body.appendChild(div);
    dom.quotaDetailPopover = div;
  }
  if (!dom.updatePopover) {
    const div = document.createElement('div');
    div.id = 'update-popover';
    div.className = 'update-popover hidden';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-label', 'Update details');
    document.body.appendChild(div);
    dom.updatePopover = div;
  }
  if (!dom.accountSwitchPopover) {
    const div = document.createElement('div');
    div.id = 'account-switch-popover';
    div.className = 'account-switch-popover hidden';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-label', 'Account switch');
    document.body.appendChild(div);
    dom.accountSwitchPopover = div;
  }
  if (!dom.accountFilterMenu) {
    const div = document.createElement('div');
    div.id = 'account-filter-menu';
    div.className = 'acc-filter-menu hidden';
    div.setAttribute('role', 'listbox');
    div.setAttribute('aria-label', 'Account filter');
    document.body.appendChild(div);
    dom.accountFilterMenu = div;
  }
  if (!dom.miniShell && dom.app) {
    const div = document.createElement('div');
    div.id = 'mini-shell';
    div.className = 'mini-shell hidden';
    div.setAttribute('aria-live', 'polite');
    if (dom.mainContent && dom.mainContent.parentNode === dom.app) {
      dom.app.insertBefore(div, dom.mainContent);
    } else {
      dom.app.appendChild(div);
    }
    dom.miniShell = div;
  }
  if (!dom.popoutBackdrop) {
    const div = document.createElement('div');
    div.id = 'popout-backdrop';
    div.className = 'modal-backdrop hidden';
    div.setAttribute('aria-hidden', 'true');
    document.body.appendChild(div);
    dom.popoutBackdrop = div;
  }
  if (!dom.popoutModal) {
    const div = document.createElement('div');
    div.id = 'popout-modal';
    div.className = 'modal-dialog hidden';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-modal', 'true');
    div.setAttribute('aria-labelledby', 'popout-modal-title');
    div.tabIndex = -1;
    document.body.appendChild(div);
    dom.popoutModal = div;
  }

  function setupLogoFallback() {
    const img = dom.brandLogoImg;
    const svg = dom.brandLogoFallback;
    if (!img || !svg) return;
    const showFallback = () => {
      img.classList.add('hidden');
      svg.classList.remove('hidden');
    };
    img.addEventListener('error', showFallback);
    if (img.complete && img.naturalWidth === 0) showFallback();
  }
  setupLogoFallback();

  // =========================================================================
  // 8. Effective View Helpers & Data Fetching
  // =========================================================================
  function isModuleActiveForView(id) {
    if (state.query.onlySet) return state.query.onlySet.has(id);
    return Boolean(state.config.modules[id]);
  }

  function isCardExpandedForView(id) {
    if (state.localExpandedOverrides.has(id)) {
      return state.localExpandedOverrides.get(id);
    }
    if (state.query.expandAll) return true;
    if (state.query.expandSet) return state.query.expandSet.has(id);
    return Boolean(state.config.expanded[id]);
  }

  function getActiveSourcesList() {
    const out = [];
    if (state.config.sources?.desktop) out.push('desktop');
    if (state.config.sources?.cli) out.push('cli');
    return out;
  }

  function hasAnyAnalyticsModule() {
    return Boolean(
      isModuleActiveForView('model-cost') ||
        isModuleActiveForView('calendar-trends') ||
        isModuleActiveForView('cache-observatory') ||
        isModuleActiveForView('request-speed') ||
        (isModuleActiveForView('io-flow') && state.ioScope === 'analytics')
    );
  }

  function getNeededSessionModules() {
    const list = [];
    if (isModuleActiveForView('live-context')) list.push('live-context');
    if (isModuleActiveForView('cache-diagnostics')) list.push('cache-diagnostics');
    if (isModuleActiveForView('io-flow') && state.ioScope === 'session') list.push('io-flow');
    return list;
  }

  function getNeededAnalyticsModules() {
    const list = [];
    if (isModuleActiveForView('io-flow') && state.ioScope === 'analytics') list.push('io-flow');
    if (isModuleActiveForView('model-cost')) list.push('model-cost');
    if (isModuleActiveForView('calendar-trends')) list.push('calendar-trends');
    if (isModuleActiveForView('cache-observatory')) list.push('cache-observatory');
    if (isModuleActiveForView('request-speed')) list.push('request-speed');
    return list;
  }

  function normalizeConfigPayload(res, { initUiRev = false, initAccRev = false, initDataRev = false } = {}) {
    if (!res) return;
    const cfg = res.config || {};
    const rawMf = cfg.quotaManualFactors && typeof cfg.quotaManualFactors === 'object' ? cfg.quotaManualFactors : null;
    let quotaCalibMode = cfg.quotaCalibMode === 'manual' ? 'manual' : 'auto';
    let quotaManualFactors = {
      M: Boolean(rawMf?.M),
      C: Boolean(rawMf?.C),
      O: Boolean(rawMf?.O)
    };
    if (['L0', 'L1', 'L2', 'L3'].includes(cfg.quotaCalibMode)) {
      quotaCalibMode = 'manual';
      if (!rawMf) {
        quotaManualFactors = {
          M: cfg.quotaCalibMode === 'L1' || cfg.quotaCalibMode === 'L2' || cfg.quotaCalibMode === 'L3',
          C: cfg.quotaCalibMode === 'L2' || cfg.quotaCalibMode === 'L3',
          O: cfg.quotaCalibMode === 'L3'
        };
      }
    }
    const obsMatrixPrimary = OBS_MATRIX_METRIC_IDS.includes(cfg.obsMatrixPrimary)
      ? cfg.obsMatrixPrimary
      : DEFAULT_CONFIG.obsMatrixPrimary;
    const rawObsSubs = Array.isArray(cfg.obsMatrixSubMetrics)
      ? cfg.obsMatrixSubMetrics
      : DEFAULT_CONFIG.obsMatrixSubMetrics;
    const obsSubSet = new Set();
    for (const id of rawObsSubs) {
      if (OBS_MATRIX_METRIC_IDS.includes(id) && id !== obsMatrixPrimary) {
        obsSubSet.add(id);
      }
    }
    const obsMatrixSubMetrics = OBS_MATRIX_METRIC_IDS.filter((id) => obsSubSet.has(id));
    const rawGapBps = Array.isArray(cfg.obsGapBreakpointsSec)
      ? cfg.obsGapBreakpointsSec
      : DEFAULT_CONFIG.obsGapBreakpointsSec;
    const obsGapBreakpointsSec = sanitizeObsGapBreakpoints(rawGapBps);
    state.config = {
      ...DEFAULT_CONFIG,
      ...cfg,
      lang: normalizeLang(cfg.lang) || DEFAULT_CONFIG.lang,
      modules: { ...DEFAULT_CONFIG.modules, ...(cfg.modules || {}) },
      expanded: { ...DEFAULT_CONFIG.expanded, ...(cfg.expanded || {}) },
      sources: { ...DEFAULT_CONFIG.sources, ...(cfg.sources || {}) },
      quotaAnchorsByPool: {
        ...(cfg.quotaAnchorsByPool && typeof cfg.quotaAnchorsByPool === 'object' ? cfg.quotaAnchorsByPool : {})
      },
      quota5hRatioByPool: {
        ...(cfg.quota5hRatioByPool && typeof cfg.quota5hRatioByPool === 'object' ? cfg.quota5hRatioByPool : {})
      },
      quotaCalibMode,
      quotaManualFactors,
      tpsAggMode: cfg.tpsAggMode === 'p50' ? 'p50' : 'weighted',
      obsMatrixPrimary,
      obsMatrixSubMetrics,
      obsGapBreakpointsSec,
      defaultRange: cfg.defaultRange === '90d'
        ? '30d'
        : ['today', '5h', '7d', '30d', 'all'].includes(cfg.defaultRange)
          ? cfg.defaultRange
          : DEFAULT_CONFIG.defaultRange,
      updateMode: ['auto', 'notify', 'off'].includes(cfg.updateMode) ? cfg.updateMode : DEFAULT_CONFIG.updateMode,
      dismissedUpdateVersion: typeof cfg.dismissedUpdateVersion === 'string' ? cfg.dismissedUpdateVersion : '',
      seenOnboardingFeatures: Array.isArray(cfg.seenOnboardingFeatures)
        ? cfg.seenOnboardingFeatures.map((x) => String(x || '').trim()).filter(Boolean)
        : [],
      switcherAutoCapture: typeof cfg.switcherAutoCapture === 'boolean' ? cfg.switcherAutoCapture : true,
      autoQuota: {
        ...DEFAULT_CONFIG.autoQuota,
        ...(cfg.autoQuota && typeof cfg.autoQuota === 'object' ? cfg.autoQuota : {})
      },
      moduleOrder: Array.isArray(cfg.moduleOrder) && cfg.moduleOrder.length
        ? cfg.moduleOrder.filter((id) => ALL_MODULE_IDS.includes(id))
        : [...DEFAULT_CONFIG.moduleOrder]
    };
    for (const id of DEFAULT_CONFIG.moduleOrder) {
      if (!state.config.moduleOrder.includes(id)) state.config.moduleOrder.push(id);
    }
    if (typeof res.version === 'string' && res.version) {
      state.runningVersion = res.version;
    }
    if (res.runtime && typeof res.runtime === 'object') {
      state.runtime = {
        mode: res.runtime.mode === 'standalone' ? 'standalone' : 'sidecar',
        readOnly: Boolean(res.runtime.readOnly),
        basePath: typeof res.runtime.basePath === 'string' ? res.runtime.basePath : '/',
      };
    }
    state.paths = res.paths || {};
    state.pricingStatus = res.pricingStatus || {};
    state.indexStatus = res.indexStatus || {};
    if (typeof res.bootId === 'string' && res.bootId) {
      state.serverBootId = res.bootId;
    }
    if (res.revs && typeof res.revs === 'object') {
      state.syncedRevs.config = Number(res.revs.config) || 0;
      if (initUiRev && state.syncedRevs.uiState < 0) {
        state.syncedRevs.uiState = Number(res.revs.uiState) || 0;
      }
      if (initAccRev && state.syncedRevs.accounts < 0) {
        state.syncedRevs.accounts = Number(res.revs.accounts) || 0;
      }
      if (initDataRev && state.syncedRevs.data < 0) {
        state.syncedRevs.data = Number(res.revs.data) || 0;
        if (typeof res.bootId === 'string' && res.bootId) {
          state.syncedDataBootId = res.bootId;
        }
      }
    }
    if (dom.readonlyPill) {
      dom.readonlyPill.classList.toggle('hidden', !state.runtime.readOnly);
    }
    if (dom.btnThemeToggle) {
      dom.btnThemeToggle.classList.remove('hidden');
      updateThemeToggleBtn();
    }
  }

  async function saveConfigPatch(patch) {
    if (isReadOnlyMode()) {
      // Read-only mode: keep view-state changes in local memory without hitting POST /api/config.
      return true;
    }
    try {
      const res = await postJson('/api/config', patch);
      normalizeConfigPayload(res);
      return true;
    } catch (err) {
      state.globalError = t('header.configSaveErr', { msg: err.message });
      renderHeader();
      return false;
    }
  }

  // =========================================================================
  // 8b. Server-Side UI State Persistence, Mini Mode & Companion Pop-out
  // =========================================================================
  const VALID_MINI_MODS_SET = new Set([
    'accountHeader',
    'liveContextRing',
    'cacheChart',
    'quotaDualBars',
    'recent5hHealth',
    'recent5hUsage',
    'recent5hSpeed',
    'todaySpend',
  ]);

  const TWO_COL_MIN_PX = 640;
  const TWO_COL_MAX_PX = 1600;
  const DEFAULT_TWO_COL_PX = 680;

  function clampAutoTwoColAbovePx(raw, fallback = DEFAULT_TWO_COL_PX) {
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) return fallback;
      return Math.max(TWO_COL_MIN_PX, Math.min(TWO_COL_MAX_PX, Math.round(raw)));
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return fallback;
      const n = Number(trimmed);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(TWO_COL_MIN_PX, Math.min(TWO_COL_MAX_PX, Math.round(n)));
    }
    return fallback;
  }

  function normalizeUiStatePayload(raw) {
    const cur = state.uiState || {};
    const validViewMode = (v) => (v === 'mini' || v === 'rail' || v === 'standard' ? v : null);
    const validThemeMode = (v) => (v === 'auto' || v === 'light' || v === 'dark' ? v : null);
    const validMiniScope = (v) => (v === 'session' || v === '5h' || v === 'today' ? v : null);
    const out = {
      viewMode: validViewMode(raw?.viewMode) || validViewMode(cur.viewMode) || 'standard',
      themeMode: validThemeMode(raw?.themeMode) || validThemeMode(cur.themeMode) || 'auto',
      miniStatsScope: validMiniScope(raw?.miniStatsScope) || validMiniScope(cur.miniStatsScope) || '5h',
      autoMiniEnabled: typeof raw?.autoMiniEnabled === 'boolean' ? raw.autoMiniEnabled : Boolean(cur.autoMiniEnabled ?? true),
      autoMiniBelowPx: (() => {
        const n = Number(raw?.autoMiniBelowPx);
        if (raw?.autoMiniBelowPx !== null && raw?.autoMiniBelowPx !== undefined && typeof raw?.autoMiniBelowPx !== 'boolean' && Number.isFinite(n)) {
          return Math.max(200, Math.min(480, Math.round(n)));
        }
        return Math.max(200, Math.min(480, Math.round(Number(cur.autoMiniBelowPx ?? 310))));
      })(),
      autoExpandEnabled: typeof raw?.autoExpandEnabled === 'boolean' ? raw.autoExpandEnabled : Boolean(cur.autoExpandEnabled ?? true),
      autoExpandAbovePx: (() => {
        const n = Number(raw?.autoExpandAbovePx);
        if (raw?.autoExpandAbovePx !== null && raw?.autoExpandAbovePx !== undefined && typeof raw?.autoExpandAbovePx !== 'boolean' && Number.isFinite(n)) {
          return Math.max(240, Math.min(800, Math.round(n)));
        }
        return Math.max(240, Math.min(800, Math.round(Number(cur.autoExpandAbovePx ?? 320))));
      })(),
      autoTwoColEnabled:
        typeof raw?.autoTwoColEnabled === 'boolean'
          ? raw.autoTwoColEnabled
          : Boolean(cur.autoTwoColEnabled ?? true),
      autoTwoColAbovePx: clampAutoTwoColAbovePx(
        raw?.autoTwoColAbovePx,
        clampAutoTwoColAbovePx(cur.autoTwoColAbovePx, DEFAULT_TWO_COL_PX)
      ),
      autoRailBelowPx: (() => {
        const n = Number(raw?.autoRailBelowPx);
        if (raw?.autoRailBelowPx !== null && raw?.autoRailBelowPx !== undefined && typeof raw?.autoRailBelowPx !== 'boolean' && Number.isFinite(n)) {
          return Math.max(140, Math.min(260, Math.round(n)));
        }
        return Math.max(140, Math.min(260, Math.round(Number(cur.autoRailBelowPx ?? 210))));
      })(),
      miniModules: Array.isArray(raw?.miniModules)
        ? [...new Set(raw.miniModules.filter((m) => typeof m === 'string' && VALID_MINI_MODS_SET.has(m)))]
        : Array.isArray(cur.miniModules)
          ? [...cur.miniModules]
          : ['accountHeader', 'liveContextRing', 'cacheChart', 'quotaDualBars', 'recent5hHealth'],
      activeTab: typeof raw?.activeTab === 'string' && raw.activeTab.trim() ? raw.activeTab.trim() : (cur.activeTab || 'overview'),
      analyticsRange: typeof raw?.analyticsRange === 'string' && raw.analyticsRange.trim() ? raw.analyticsRange.trim() : (cur.analyticsRange || '7d'),
      selectedAccountFilter: typeof raw?.selectedAccountFilter === 'string' && raw.selectedAccountFilter.trim() ? raw.selectedAccountFilter.trim() : (cur.selectedAccountFilter || 'all'),
      collapsedSections:
        raw?.collapsedSections && typeof raw.collapsedSections === 'object' && !Array.isArray(raw.collapsedSections)
          ? { ...raw.collapsedSections }
          : { ...(cur.collapsedSections || {}) },
    };
    return out;
  }

  function applyRestoredUiState(raw, { fromCrossSessionSync = false } = {}) {
    if (!raw || typeof raw !== 'object') return { dataChanged: false };
    const prevRange = state.rangeKey;
    const prevAccount = state.accountId;
    const prevViewMode = state.uiState?.viewMode;
    const ui = normalizeUiStatePayload(raw);
    state.uiState = ui;
    state.uiStateLoaded = true;
    applyThemeMode(ui.themeMode || 'auto');

    if (ui.activeTab === 'requests' || ui.activeTab === 'speed') {
      state.reqSpeed.tab = ui.activeTab;
    } else if (ui.activeTab === 'matrix' || ui.activeTab === 'timeline' || ui.activeTab === 'compare') {
      state.obsView = ui.activeTab;
    }

    if (
      (fromCrossSessionSync || !state.userChangedRange) &&
      ['today', '5h', '7d', '30d', 'all'].includes(ui.analyticsRange)
    ) {
      state.rangeKey = ui.analyticsRange;
      if (state.config) state.config.defaultRange = ui.analyticsRange;
    }
    if ((fromCrossSessionSync || !state.userChangedAccount) && ui.selectedAccountFilter) {
      state.accountId = ui.selectedAccountFilter;
      if (state.config) state.config.defaultAccountId = ui.selectedAccountFilter;
      if (state.accountsState) reconcileSelectedAccount();
    }
    if (ui.collapsedSections && typeof ui.collapsedSections === 'object') {
      for (const [k, collapsed] of Object.entries(ui.collapsedSections)) {
        if (ALL_MODULE_IDS.includes(k) && typeof collapsed === 'boolean') {
          state.config.expanded[k] = !collapsed;
        }
      }
    }
    if (fromCrossSessionSync && prevViewMode !== ui.viewMode) {
      if (ui.viewMode === 'mini' || ui.viewMode === 'rail') {
        state.narrowForcedStandard = false;
        state.wideAutoExpandedStandard = false;
        state.autoCollapsedActive = false;
      } else {
        state.wideAutoExpandedStandard = false;
        state.autoCollapsedActive = false;
      }
    }
    if (!ui.autoMiniEnabled) {
      state.autoCollapsedActive = false;
      state.narrowForcedStandard = false;
    }
    if (!ui.autoExpandEnabled) {
      state.wideAutoExpandedStandard = false;
    }
    return {
      dataChanged:
        prevRange !== state.rangeKey ||
        prevAccount !== state.accountId ||
        prevViewMode !== ui.viewMode,
    };
  }

  const UI_STATE_RETRY_DELAYS_MS = [150, 350, 700];

  function mergeUiStatePatchObjects(base, overlay) {
    const a = base && typeof base === 'object' ? base : null;
    const b = overlay && typeof overlay === 'object' ? overlay : null;
    if (!a && !b) return null;
    if (!a) return { ...b, ...(b.collapsedSections ? { collapsedSections: { ...b.collapsedSections } } : {}) };
    if (!b) return { ...a, ...(a.collapsedSections ? { collapsedSections: { ...a.collapsedSections } } : {}) };
    return {
      ...a,
      ...b,
      ...(a.collapsedSections || b.collapsedSections
        ? {
            collapsedSections: {
              ...(a.collapsedSections || {}),
              ...(b.collapsedSections || {}),
            },
          }
        : {}),
    };
  }

  function schedulePersistUiState(patch) {
    if (!patch || typeof patch !== 'object') return;
    const cleanDelta = {};
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'selectedConversationId' || k === 'conversationId' || k === '__proto__' || k === 'constructor' || k === 'prototype') {
        continue;
      }
      cleanDelta[k] = v;
    }
    const localMerged = { ...cleanDelta };
    if (cleanDelta.collapsedSections && typeof cleanDelta.collapsedSections === 'object') {
      localMerged.collapsedSections = {
        ...(state.uiState.collapsedSections || {}),
        ...cleanDelta.collapsedSections,
      };
    }
    state.uiState = normalizeUiStatePayload({ ...state.uiState, ...localMerged });
    state.uiStateLocalSeq += 1;

    if (isReadOnlyMode()) return;

    const netPatch = { ...cleanDelta };
    if (state.query.mode && 'viewMode' in netPatch) {
      delete netPatch.viewMode;
    }
    if (Object.keys(netPatch).length === 0) return;

    if (state.uiStateRetryTimer) {
      clearTimeout(state.uiStateRetryTimer);
      state.uiStateRetryTimer = null;
    }
    state.uiStateRetryCount = 0;
    const hadError = Boolean(state.uiStateSaveError);
    state.uiStateSaveError = '';
    const carryFailed = state.uiStateFailedPatch;
    state.uiStateFailedPatch = null;

    const basePending = mergeUiStatePatchObjects(carryFailed, state.uiStatePendingPatch);
    state.uiStatePendingPatch = mergeUiStatePatchObjects(basePending, netPatch);
    if (hadError) {
      renderHeader();
      if (state.settingsOpen) renderSettingsIfNotEditing();
    }

    if (state.uiStatePersistTimer) {
      clearTimeout(state.uiStatePersistTimer);
    }
    state.uiStatePersistTimer = setTimeout(() => {
      state.uiStatePersistTimer = null;
      void flushPendingUiStatePatches();
    }, 300);
  }

  async function flushPendingUiStatePatches() {
    if (state.uiStatePatching) return;
    state.uiStatePatching = true;
    try {
      while (state.uiStatePendingPatch && !isReadOnlyMode()) {
        if (state.uiStatePersistTimer) {
          clearTimeout(state.uiStatePersistTimer);
          state.uiStatePersistTimer = null;
        }
        if (state.uiStateRetryTimer) {
          clearTimeout(state.uiStateRetryTimer);
          state.uiStateRetryTimer = null;
        }
        const toSend = state.uiStatePendingPatch;
        state.uiStatePendingPatch = null;
        try {
          const res = await patchJson('/api/ui-state', toSend);
          state.uiStateRetryCount = 0;
          state.uiStateFailedPatch = null;
          const hadError = Boolean(state.uiStateSaveError);
          state.uiStateSaveError = '';
          if (res && typeof res === 'object') {
            const pending = state.uiStatePendingPatch;
            const merged = pending ? mergeUiStatePatchObjects(res, pending) : res;
            state.uiState = normalizeUiStatePayload(merged);
            if (state.syncedRevs.uiState >= 0) {
              state.syncedRevs.uiState += 1;
            }
          }
          if (hadError) {
            renderHeader();
            if (state.settingsOpen) renderSettingsIfNotEditing();
          }
        } catch (err) {
          const requeued = mergeUiStatePatchObjects(toSend, state.uiStatePendingPatch);
          const status = Number(err?.status || 0);
          const isRetryable = status === 0 || status === 429 || status === 503 || status >= 500;
          if (isRetryable && state.uiStateRetryCount < UI_STATE_RETRY_DELAYS_MS.length && !isReadOnlyMode()) {
            const delayMs = UI_STATE_RETRY_DELAYS_MS[state.uiStateRetryCount] || 700;
            state.uiStateRetryCount += 1;
            state.uiStatePendingPatch = requeued;
            state.uiStateRetryTimer = setTimeout(() => {
              state.uiStateRetryTimer = null;
              void flushPendingUiStatePatches();
            }, delayMs);
            break;
          }
          state.uiStatePendingPatch = null;
          state.uiStateFailedPatch = requeued;
          state.uiStateSaveError = err?.message || String(err || 'save failed');
          renderHeader();
          if (state.settingsOpen) renderSettingsIfNotEditing();
          break;
        }
      }
    } finally {
      state.uiStatePatching = false;
    }
  }

  function updateThemeToggleBtn() {
    if (!dom.btnThemeToggle) return;
    const mode = state.uiState?.themeMode || 'auto';
    const modeLbl =
      mode === 'light'
        ? t('companion.themeLight')
        : mode === 'dark'
          ? t('companion.themeDark')
          : t('companion.themeAuto');
    const tip = t('companion.themeToggleTip', { mode: modeLbl });
    dom.btnThemeToggle.title = tip;
    dom.btnThemeToggle.setAttribute('aria-label', tip);
    dom.btnThemeToggle.classList.toggle('active', mode !== 'auto');
    if (mode === 'light') {
      dom.btnThemeToggle.innerHTML =
        '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
    } else if (mode === 'dark') {
      dom.btnThemeToggle.innerHTML =
        '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
    } else {
      dom.btnThemeToggle.innerHTML =
        '<svg class="icon" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3v18"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/></svg>';
    }
  }

  function applyThemeMode(mode) {
    const queryTheme = state.query?.theme === 'dark' || state.query?.theme === 'light' ? state.query.theme : null;
    const clean = queryTheme || (mode === 'light' || mode === 'dark' ? mode : 'auto');
    const root = document.documentElement;
    if (!queryTheme) {
      writeCachedUserThemeMode(clean);
    }
    state.applyingThemeInternal = true;
    try {
      if (clean === 'auto') {
        delete root.dataset.themeOverride;
        if (typeof window.__AGY_LENS_SET_THEME__ === 'function') {
          let osDark = false;
          try {
            osDark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
          } catch (_) {}
          try {
            window.localStorage.removeItem('agy-lens-theme');
          } catch (_) {}
          window.__AGY_LENS_SET_THEME__(osDark ? 'dark' : 'light', false);
        } else {
          const detected = probeBackgroundLuminanceTheme();
          if (detected) {
            _cachedHostTheme = detected;
            state.hostTheme = detected;
          }
          const fallbackHost =
            detected ||
            _cachedHostTheme ||
            state.hostTheme ||
            (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
          root.dataset.theme = fallbackHost;
        }
      } else {
        root.dataset.themeOverride = clean;
        root.dataset.theme = clean;
        if (typeof window.__AGY_LENS_SET_THEME__ === 'function') {
          window.__AGY_LENS_SET_THEME__(clean, !queryTheme);
        }
      }
    } finally {
      state.applyingThemeInternal = false;
    }
    updateThemeToggleBtn();
  }

  // Track host Antigravity theme changes when user is in Auto mode.
  if (typeof MutationObserver === 'function') {
    const themeObs = new MutationObserver(() => {
      if (state.applyingThemeInternal) return;
      const cur = document.documentElement.dataset.theme;
      if (cur === 'dark' || cur === 'light') {
        state.hostTheme = cur;
        const mode = state.query?.theme || state.uiState?.themeMode || 'auto';
        if (mode === 'light' || mode === 'dark') {
          if (cur !== mode) {
            state.applyingThemeInternal = true;
            document.documentElement.dataset.theme = mode;
            state.applyingThemeInternal = false;
          }
        }
      }
    });
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function isMiniModeActive() {
    if ((state.query.mode === 'mini' || state.query.mode === 'rail') && !state.miniOverrideExit) return true;
    if (state.query.mode === 'standard') return false;
    const autoExpandOn = Boolean(state.uiState?.autoExpandEnabled ?? true);
    if (state.wideAutoExpandedStandard && autoExpandOn) return false;
    if (state.uiState?.viewMode === 'mini' || state.uiState?.viewMode === 'rail') return true;
    const autoOn = Boolean(state.uiState?.autoMiniEnabled ?? true);
    if (!autoOn) return false;
    if (state.autoCollapsedActive && !state.narrowForcedStandard) return true;
    const threshold = Math.max(200, Math.min(480, Math.round(Number(state.uiState?.autoMiniBelowPx ?? 310))));
    if (state.viewportWidth > 0 && state.viewportWidth <= threshold && !state.narrowForcedStandard) {
      state.autoCollapsedActive = true;
      return true;
    }
    return false;
  }

  function getEffectiveTwoColPrefs() {
    const ov = state.localLayoutOverride || {};
    const abovePx = clampAutoTwoColAbovePx(
      ov.abovePx !== null && ov.abovePx !== undefined ? ov.abovePx : state.uiState?.autoTwoColAbovePx,
      DEFAULT_TWO_COL_PX
    );
    let enabled;
    if (typeof ov.enabled === 'boolean') {
      enabled = ov.enabled;
    } else if (state.query?.layout === 'single') {
      enabled = false;
    } else {
      enabled = Boolean(state.uiState?.autoTwoColEnabled ?? true);
    }
    return { enabled, abovePx };
  }

  function getActiveStandardModuleIds() {
    const order = state.config?.moduleOrder || DEFAULT_CONFIG.moduleOrder;
    return order.filter((id) => ALL_MODULE_IDS.includes(id) && isModuleActiveForView(id));
  }

  function syncStandardLayoutState(enabledCountOverride = null) {
    const isMini = isMiniModeActive();
    const w = state.viewportWidth > 0 ? state.viewportWidth : measureEffectiveViewportWidth();
    const enabledCount =
      typeof enabledCountOverride === 'number' ? enabledCountOverride : getActiveStandardModuleIds().length;
    const prefs = getEffectiveTwoColPrefs();

    const twoColActive = !isMini && enabledCount > 1 && prefs.enabled && w >= prefs.abovePx;
    const isSingleStd = !isMini && !twoColActive;
    const cssWidePad =
      (typeof window !== 'undefined' &&
        ((typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 680px)').matches) ||
          Number(window.innerWidth) >= 680)) ||
      w >= 680;
    const mainPadX = cssWidePad ? 36 : 24;
    const cardChromeX = 16; // 2px card border + 14px .card-body horizontal padding
    const singleColCardInnerW = isSingleStd && w > 0 ? Math.max(0, Math.min(w, 860) - mainPadX - cardChromeX) : 0;
    const singleColWide = isSingleStd && singleColCardInnerW >= 560;
    const singleColWidthTier = !singleColWide ? 0 : singleColCardInnerW >= 740 ? 2 : 1;
    const twoColUltraWide = twoColActive && w >= 1040;

    state.twoColActive = twoColActive;
    state.singleColCardInnerW = singleColCardInnerW;
    state.singleColWide = singleColWide;
    state.singleColWidthTier = singleColWidthTier;
    state.twoColUltraWide = twoColUltraWide;

    if (dom.app?.classList) {
      dom.app.classList.toggle('is-two-col-layout', twoColActive);
      dom.app.classList.toggle('is-single-col-layout', isSingleStd);
      dom.app.classList.toggle('is-single-wide', singleColWide);
      dom.app.classList.toggle('is-two-col-ultra-wide', twoColUltraWide);
    }

    const leftPad = getLang() === 'en' ? 24 : 18;
    const calFitCols = isSingleStd && singleColCardInnerW > 0
      ? Math.max(16, Math.min(52, Math.floor((singleColCardInnerW - leftPad - 2 + 3) / 14)))
      : twoColActive
        ? 24
        : 16;
    state.calFitCols = calFitCols;

    return {
      isMini,
      twoColActive,
      singleColWide,
      singleColWidthTier,
      twoColUltraWide,
      singleColCardInnerW,
      calFitCols,
    };
  }

  function syncViewModeLayout() {
    const isMini = isMiniModeActive();
    const isRail = isMini && Boolean(miniUiRef?.isRailLayout?.());
    document.documentElement.dataset.viewMode = isRail ? 'rail' : isMini ? 'mini' : 'standard';
    if (dom.stickyHeader) {
      dom.stickyHeader.classList.toggle('hidden', isMini || Boolean(state.query.hideHeader));
    }
    if (dom.mainContent) {
      dom.mainContent.classList.toggle('hidden', isMini);
    }
    if (dom.miniShell) {
      dom.miniShell.classList.toggle('hidden', !isMini);
    }
    if (dom.btnMiniToggle) {
      dom.btnMiniToggle.classList.toggle('active', isMini);
      dom.btnMiniToggle.setAttribute('aria-pressed', isMini ? 'true' : 'false');
    }
    if (isMini && state.pinnedHelpEl && dom.modulesGrid?.contains?.(state.pinnedHelpEl)) {
      dismissHelpPin();
    }
    if (isMini && state.onboarding?.open) {
      closeOnboardingModal();
    }
    if (dom.onboardingBanner) {
      if (isMini) dom.onboardingBanner.classList.add('hidden');
      else if (state.booted) renderOnboardingBanner();
    }
    syncStandardLayoutState();
    return isMini;
  }

  function renderMiniView() {
    const isMini = syncViewModeLayout();
    if (!isMini || !dom.miniShell || !miniUiRef) return;
    dom.miniShell.innerHTML = miniUiRef.renderMiniShell();
  }

  function toggleMiniMode(targetMode = null) {
    const curMini = isMiniModeActive();
    const nextMode =
      targetMode === 'rail' || targetMode === 'mini' || targetMode === 'standard'
        ? targetMode
        : curMini
          ? 'standard'
          : 'mini';
    const nextMini = nextMode !== 'standard';
    const threshold = Math.max(200, Math.min(480, Math.round(Number(state.uiState?.autoMiniBelowPx ?? 310))));
    const isNarrow = state.viewportWidth > 0 && state.viewportWidth <= threshold;

    if (nextMini) {
      state.miniOverrideExit = false;
      state.narrowForcedStandard = false;
      state.wideAutoExpandedStandard = false;
      state.autoCollapsedActive = false;
      state.miniCustomizeOpen = false;
      schedulePersistUiState({ viewMode: 'mini' });
    } else {
      if (state.query.mode === 'mini' || state.query.mode === 'rail') {
        state.miniOverrideExit = true;
      }
      state.narrowForcedStandard = isNarrow;
      state.wideAutoExpandedStandard = false;
      state.autoCollapsedActive = false;
      state.miniCustomizeOpen = false;
      schedulePersistUiState({ viewMode: 'standard' });
    }
    renderAll();
    if (nextMini || !state.analytics) {
      void refreshAll(true);
    }
  }

  async function fetchCompanionStatus({ syncDrafts = false } = {}) {
    const po = state.popout;
    po.loading = true;
    try {
      const data = await getJson('/api/companion-web');
      po.data = data;
      if (syncDrafts || !po.open) {
        po.portDraft = String(data.configuredPort ?? data.port ?? 19415);
        po.readOnlyDraft = data.readOnly !== undefined ? Boolean(data.readOnly) : true;
        if (data.isRemoteHost) po.sshOpen = true;
      }
      po.error = data.lastError || '';
    } catch (err) {
      po.error = err.message;
    } finally {
      po.loading = false;
      if (po.open) renderPopoutModal();
      if (state.settingsOpen) renderSettingsIfNotEditing();
    }
  }

  async function saveCompanionConfig(patch) {
    if (isReadOnlyMode()) return;
    const po = state.popout;
    po.saving = true;
    po.error = '';
    if (po.open) renderPopoutModal();
    if (state.settingsOpen) renderSettings();
    try {
      const data = await postJson('/api/companion-web', patch);
      po.data = data;
      po.portDraft = String(data.configuredPort ?? data.port ?? 19415);
      po.readOnlyDraft = data.readOnly !== undefined ? Boolean(data.readOnly) : true;
      if (data.isRemoteHost) po.sshOpen = true;
      if (data.lastError) po.error = data.lastError;
    } catch (err) {
      po.error = err.message;
    } finally {
      po.saving = false;
      if (po.open) renderPopoutModal();
      if (state.settingsOpen) renderSettings();
    }
  }

  function openPopoutModal() {
    dismissHelpPin();
    dismissQuotaDetailPopover();
    dismissObsCellPopover();
    closeCustomDropdown();
    state.popout.open = true;
    state.popout.error = '';
    if (dom.btnPopout) dom.btnPopout.setAttribute('aria-expanded', 'true');
    renderPopoutModal();
    if (dom.popoutModal) dom.popoutModal.focus({ preventScroll: true });
    void fetchCompanionStatus({ syncDrafts: true });
  }

  function closePopoutModal() {
    state.popout.open = false;
    state.popout.error = '';
    if (dom.btnPopout) dom.btnPopout.setAttribute('aria-expanded', 'false');
    if (dom.popoutBackdrop) dom.popoutBackdrop.classList.add('hidden');
    if (dom.popoutModal) dom.popoutModal.classList.add('hidden');
  }

  function renderPopoutModal() {
    const modal = dom.popoutModal;
    const backdrop = dom.popoutBackdrop;
    if (!modal || !backdrop) return;
    const po = state.popout;
    if (!po.open) {
      backdrop.classList.add('hidden');
      modal.classList.add('hidden');
      return;
    }
    const ro = isReadOnlyMode();
    const d = po.data || {};
    const running = Boolean(d.running);
    const enabled = Boolean(d.enabled);
    const port = d.port || Number(po.portDraft) || 19415;
    const miniUrl =
      d.miniUrl ||
      (isStandaloneMode()
        ? `${window.location.origin}${window.location.pathname}?mode=mini`
        : `http://127.0.0.1:${port}/?mode=mini`);
    const sshCmd = d.sshTunnelCommand || `ssh -N -L 127.0.0.1:${port}:127.0.0.1:${port} ${d.hostname || 'localhost'}`;
    const isRemote = Boolean(d.isRemoteHost);
    const showSsh = isRemote || po.sshOpen;
    const statusBadge = running
      ? `<span class="pill xs ok">${esc(t('companion.statusRunning', { port }))}</span>`
      : `<span class="pill xs outline">${esc(t('companion.statusStopped'))}</span>`;

    const standaloneNote = isStandaloneMode() && !d.canManageServer
      ? `<div class="muted-note" style="font-size:11px">${esc(t('companion.standaloneNote'))}</div>`
      : '';

    modal.innerHTML = `
      <div class="modal-head">
        <div class="modal-title-wrap">
          <h3 id="popout-modal-title" class="modal-title">${esc(t('companion.modalTitle'))}</h3>
          ${statusBadge}
        </div>
        <button type="button" class="icon-btn" data-action="close-popout-modal" aria-label="${esc(t('common.cancel'))}">
          <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
        </button>
      </div>
      <div class="modal-body">
        ${standaloneNote}
        <div class="set-mod-row">
          <div class="set-mod-meta">
            <span class="set-mod-name">${esc(t('companion.toggleServerLabel'))}</span>
            <span class="set-mod-desc">${esc(t('companion.enableDesc'))}</span>
          </div>
          <label class="switch">
            <input type="checkbox" data-action="popout-toggle-enabled" ${enabled ? 'checked' : ''} ${ro || po.saving ? 'disabled' : ''}>
            <span class="switch-track"></span>
          </label>
        </div>
        <div class="set-mod-row">
          <div class="set-mod-meta">
            <span class="set-mod-name">${esc(t('companion.readOnlyLabel'))}</span>
            <span class="set-mod-desc">${esc(t('companion.readOnlyDesc'))}</span>
          </div>
          <label class="switch">
            <input id="popout-ro-check" type="checkbox" data-action="popout-toggle-ro" ${po.readOnlyDraft ? 'checked' : ''} ${ro || po.saving ? 'disabled' : ''}>
            <span class="switch-track"></span>
          </label>
        </div>
        <div class="set-mod-row companion-port-row">
          <div class="set-mod-meta">
            <label for="popout-port-input" class="set-mod-name">${esc(t('companion.portLabel'))}</label>
          </div>
          <div class="companion-port-controls">
            <input id="popout-port-input" class="companion-port-input num mono" type="number" min="1024" max="65535" step="1" value="${esc(po.portDraft)}" ${ro || po.saving ? 'disabled' : ''}>
            ${!ro ? `<button type="button" class="btn-sm primary" data-action="popout-apply-settings" ${po.saving ? 'disabled' : ''}>${esc(t('companion.applyBtn'))}</button>` : ''}
          </div>
        </div>
        <div class="field">
          <label>${esc(t('companion.miniUrlLabel'))}</label>
          ${
            running || isStandaloneMode()
              ? `<div class="popout-url-row">
                   <a class="popout-url-code mono truncate" href="${esc(miniUrl)}" target="_blank" rel="noopener noreferrer">${esc(miniUrl)}</a>
                   <button type="button" class="btn-xs" data-action="popout-copy-url" data-url="${esc(miniUrl)}">${esc(po.copyUrlStatus || t('companion.copyUrlBtn'))}</button>
                   <a class="btn-xs primary" href="${esc(miniUrl)}" target="_blank" rel="noopener noreferrer">${esc(t('companion.openMiniLink'))}</a>
                 </div>`
              : `<div class="popout-stopped-box">
                   <span class="muted-note" style="font-size:11px">${esc(t('companion.stoppedUrlHint'))}</span>
                   ${!ro ? `<button type="button" class="btn-sm primary" data-action="popout-quick-start" ${po.saving ? 'disabled' : ''}>${esc(t('companion.quickStartBtn'))}</button>` : ''}
                 </div>`
          }
        </div>
        <div class="set-fold-block">
          <button type="button" class="set-fold-toggle is-full ${showSsh ? 'open' : ''}" data-action="popout-toggle-ssh" aria-expanded="${showSsh}">
            <span class="set-fold-toggle-left">
              <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
              <span>${esc(t('companion.remoteAccordionTitle'))}</span>
            </span>
            ${isRemote ? `<span class="pill xs accent popout-remote-pill">${esc(t('companion.remoteShortBadge'))}</span>` : ''}
          </button>
          ${
            showSsh
              ? `<div style="display:flex;flex-direction:column;gap:5px;padding-top:4px">
                   ${isRemote && d.hostname ? `<div class="popout-remote-host mono">${esc(t('companion.remoteHostLine', { host: d.hostname }))}</div>` : ''}
                   <div class="muted-note" style="font-size:10.5px">${esc(t('companion.sshHint'))}</div>
                   <pre class="popout-ssh-pre mono">${esc(sshCmd)}</pre>
                   <div style="display:flex;justify-content:flex-end">
                     <button type="button" class="btn-xs" data-action="popout-copy-ssh" data-cmd="${esc(sshCmd)}">${esc(po.copySshStatus || t('companion.copySshBtn'))}</button>
                   </div>
                 </div>`
              : ''
          }
        </div>
        <div class="popout-tip-box">
          <strong>${esc(t('companion.alwaysOnTopTitle'))}</strong>
          <span>${esc(t('companion.alwaysOnTopTip'))}</span>
        </div>
        ${po.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(po.error)}</div>` : ''}
      </div>
    `;

    backdrop.classList.remove('hidden');
    modal.classList.remove('hidden');
  }

  let quotaRequestId = 0;
  let overviewRequestId = 0;
  let detailRequestId = 0;
  let quotaAccount = state.accountId;
  let quotaDataRev = -1;

  function syncQuotaAccount() {
    if (quotaAccount === state.accountId) return;
    quotaAccount = state.accountId;
    quotaRequestId++;
    state.quotaData = null;
    state.quotaError = null;
    closeQuotaDetails();
  }

  function closeQuotaDetails() {
    state.quotaEditingAnchorId = null;
    state.quotaAnchorWinFilter = 'all';
    for (const key of Object.keys(state.quotaDetails)) {
      if (key !== 'switches' && key !== 'resets') delete state.quotaDetails[key];
    }
  }

  // Each open list or lab owns its own request. Closing or replacing it retires pending reads.
  async function loadQuotaDetail(key, append = false) {
    const pages = state.quotaDetails;
    const previous = pages[key];
    if (append && (!previous || previous.loading || !(previous.nextCursor || previous.error))) return;
    const filter = state.accountId;
    const account = state.quotaData?.accountId || filter || 'all';
    const settings = key === 'switches' || key === 'resets';
    const lab = key.includes(':');
    const query = new URLSearchParams();
    let path = '/api/quota/history';
    if (lab) {
      const [pool, windowType] = key.split(':');
      path = '/api/quota/calibration';
      query.set('pool', pool);
      query.set('window', windowType);
    } else {
      if (key === 'switches') path = '/api/accounts/switches';
      else query.set('kind', key);
      if (append && previous.nextCursor) query.set('cursor', previous.nextCursor);
      query.set('limit', '50');
      if (key === 'anchors' && state.quotaAnchorWinFilter !== 'all') query.set('window', state.quotaAnchorWinFilter);
    }
    if (!settings) query.set('account', account);
    const requestId = ++detailRequestId;
    const page = { ...(append ? previous : { items: [] }), requestId, loading: true, error: false };
    pages[key] = page;
    const isCurrent = () => pages[key]?.requestId === requestId && (settings || state.accountId === filter);
    try {
      const data = await getJson(`${path}?${query}`);
      if (!isCurrent()) return;
      if (lab) page.detail = data;
      else {
        page.items = page.items.concat(data.items);
        page.totalCount = data.totalCount;
        page.nextCursor = data.hasMore ? data.nextCursor : null;
      }
    } catch {
      if (!isCurrent()) return;
      page.error = true;
    }
    page.loading = false;
    if (settings) renderSettingsIfNotEditing();
    else renderGrid();
  }

  function toggleQuotaDetail(key) {
    if (state.quotaDetails[key]) delete state.quotaDetails[key];
    else void loadQuotaDetail(key);
  }

  function invalidateQuotaOverview() {
    overviewRequestId++;
    state.quotaOverviewInflight = null;
    state.quotaOverview = null;
  }

  function overviewIsOlder(overview) {
    const syncedRev = state.pendingFullResync ? -1 : state.syncedRevs?.data ?? -1;
    const rev = Math.max(quotaDataRev, state.quotaData?.dataRev ?? -1, syncedRev);
    return (overview?.dataRev ?? -1) < rev;
  }

  function invalidateQuotaMutation(path, result) {
    const anchors = path.startsWith('/api/quota/anchors') || path === '/api/auto-quota/sync' ||
      path === '/api/accounts/merge' || path === '/api/accounts/switch-proposals/confirm';
    const resets = path.startsWith('/api/quota/global-resets');
    const switches = path === '/api/accounts/switch' || path.startsWith('/api/accounts/switch/') ||
      path === '/api/accounts/switch-proposals/confirm' || path === '/api/accounts/merge' ||
      result?.detection?.switchEntry || result?.syncResult?.switchNotice;
    if (!anchors && !resets && !switches) return;
    if (resets && state.quotaDetails.resets) void loadQuotaDetail('resets');
    if (switches && state.quotaDetails.switches) void loadQuotaDetail('switches');
    if (anchors || resets) {
      void refreshQuotaOnly();
    } else {
      quotaRequestId++;
      invalidateQuotaOverview();
      reloadOpenQuotaDetails();
    }
  }

  function reloadOpenQuotaDetails() {
    if (state.quotaDetails.anchors) void loadQuotaDetail('anchors');
    for (const key of Object.keys(state.quotaDetails)) {
      if (key.includes(':')) void loadQuotaDetail(key);
    }
  }

  function quotaInputs(data) {
    return JSON.stringify([
      data.counts, data.estimationSettings, data.quotaRev,
      data.summaries?.map((s) => [
        s.pool, s.windowType, s.latestAnchor, s.cycleWindowStart, s.cycleResetAt,
        s.estimation?.calibration, s.estimation?.modelMix, s.estimation?.windowSpendUsd,
      ]),
    ]);
  }

  function quotaConfigKey() {
    const { quotaCalibMode, quotaManualFactors, quotaAnchorsByPool, quota5hRatioByPool } = state.config;
    return JSON.stringify([quotaCalibMode, quotaManualFactors, quotaAnchorsByPool, quota5hRatioByPool]);
  }

  async function fetchCompactQuota({ detailsRefreshed = false } = {}) {
    syncQuotaAccount();
    const account = state.accountId || 'all';
    const requestId = ++quotaRequestId;
    const overviewId = account === 'all' ? ++overviewRequestId : null;
    try {
      const data = await getJson(`/api/quota/anchors?account=${encodeURIComponent(account)}&compact=1`);
      if (requestId !== quotaRequestId || account !== (state.accountId || 'all')) return null;
      const previous = state.quotaData;
      // Health can report this revision first, while the compact request is still running.
      const revisionChanged = previous?.dataRev !== data.dataRev && quotaDataRev !== data.dataRev;
      const inputsChanged = previous && (revisionChanged || quotaInputs(previous) !== quotaInputs(data));
      quotaDataRev = Math.max(quotaDataRev, data.dataRev ?? -1);
      state.quotaData = data;
      // A replacement request retires even an in-flight append via its requestId.
      if (revisionChanged && state.quotaDetails.switches) void loadQuotaDetail('switches');
      if (!detailsRefreshed) {
        if (inputsChanged) reloadOpenQuotaDetails();
        if (state.quotaDetails.resets &&
            (revisionChanged || previous?.counts?.globalResets !== data.counts?.globalResets)) {
          void loadQuotaDetail('resets');
        }
      }
      if (data.estimationSettings) {
        state.quotaEstimation.data = { ...state.quotaEstimation.data, ...data.estimationSettings };
        state.quotaEstimation.loaded = true;
      }
      if (overviewId === overviewRequestId && !overviewIsOlder(data)) {
        state.quotaOverview = data.byAccount ? data : null;
        if (state.accSwitchOpen && data.byAccount) renderAccountSwitchPopover();
      } else if (account !== 'all') {
        const projectionChanged = data.summaries?.some((s, i) => {
          const prior = previous?.summaries?.[i];
          return s.projectedRemainingPct !== prior?.projectedRemainingPct || s.pacing?.status !== prior?.pacing?.status ||
            s.cycleState !== prior?.cycleState || s.cycleSpendUsd !== prior?.cycleSpendUsd;
        });
        if (!previous || inputsChanged || projectionChanged || (state.quotaOverview && overviewIsOlder(state.quotaOverview))) {
          invalidateQuotaOverview();
          if (state.accSwitchOpen) renderAccountSwitchPopover();
        }
      }
      state.quotaError = null;
      return data;
    } catch (err) {
      if (requestId === quotaRequestId && account === state.accountId) state.quotaError = err.message;
      throw err;
    }
  }

  async function refreshQuotaOnly() {
    reloadOpenQuotaDetails();
    invalidateQuotaOverview();
    await fetchCompactQuota({ detailsRefreshed: true }).catch(() => null);
    if (isMultiAccountActive() && state.accountId !== 'all') void ensureQuotaOverviewByAccount();
    renderGrid();
    renderSettingsIfNotEditing();
  }

  async function fetchRequestsPage({ silent = false } = {}) {
    const rs = state.reqSpeed;
    const seq = ++rs.reqSeq;
    const hadData = Boolean(rs.data);
    if (!silent) {
      rs.loading = true;
      rs.error = '';
      if (!hadData) renderGrid();
    }
    try {
      const srcs = encodeURIComponent(getActiveSourcesList().join(','));
      const acc = encodeURIComponent(state.accountId || 'all');
      let qs = `range=${encodeURIComponent(state.rangeKey)}&sources=${srcs}&account=${acc}`;
      qs += `&deviceScope=${encodeURIComponent(state.deviceScope || 'local_only')}`;
      if (state.workspaceFilter) qs += `&workspace=${encodeURIComponent(state.workspaceFilter)}`;
      if (state.rangeKey === 'custom' && state.customFrom && state.customTo) {
        qs += `&from=${encodeURIComponent(state.customFrom)}&to=${encodeURIComponent(state.customTo)}`;
      }
      qs += `&model=${encodeURIComponent(rs.model || 'all')}`;
      qs += `&sourceFilter=${encodeURIComponent(rs.sourceFilter || 'all')}`;
      qs += `&flag=${encodeURIComponent(rs.flag || 'all')}`;
      qs += `&sort=${encodeURIComponent(rs.sort || 'time')}&dir=${encodeURIComponent(rs.dir || 'desc')}`;
      qs += `&page=${encodeURIComponent(rs.page || 1)}&pageSize=${encodeURIComponent(rs.pageSize || 15)}`;
      const res = await getJson(`/api/requests?${qs}`);
      if (seq !== rs.reqSeq) return; // drop stale out-of-order response
      rs.data = res;
      if (res && typeof res.page === 'number') rs.page = res.page;
      rs.error = '';
    } catch (err) {
      if (seq !== rs.reqSeq) return;
      rs.error = err.message;
    } finally {
      if (seq === rs.reqSeq) {
        rs.loading = false;
        if (!silent) renderGrid();
      }
    }
  }

  async function refreshAll(
    manual = false,
    {
      isBoot = false,
      userClickedRefresh = false,
      skipSync = false,
      markSyncedDataRev = null,
      markBootId = '',
      clearPendingFullResync = false,
    } = {}
  ) {
    if (state.refreshing) {
      if (manual) state.pendingManualRefresh = true;
      else state.pendingDataRefresh = true;
      if (Number.isFinite(Number(markSyncedDataRev))) {
        if (markBootId && markBootId !== state.pendingSyncedBootId) {
          state.pendingSyncedDataRev = Number(markSyncedDataRev);
          state.pendingSyncedBootId = markBootId;
        } else {
          state.pendingSyncedDataRev = Math.max(Number(state.pendingSyncedDataRev ?? -1), Number(markSyncedDataRev));
        }
      }
      if (clearPendingFullResync) state.pendingClearFullResync = true;
      return;
    }
    if (!manual && document.visibilityState !== 'visible') return;

    state.refreshing = true;
    state.globalError = '';
    updateFreshnessUI();
    dom.btnRefresh.classList.add('spinning');

    try {
      // Self-heal config & accounts in parallel if initial boot hit a transient restart window.
      let fetchedAccounts = Boolean(state.accountsState && isBoot);
      if (!state.configLoaded || !state.accountsState) {
        const initJobs = [];
        if (!state.configLoaded) {
          initJobs.push(
            getJson('/api/config')
              .then((cfgRes) => {
                normalizeConfigPayload(cfgRes);
                state.configLoaded = true;
                if (!state.userChangedRange) {
                  state.rangeKey = state.config.defaultRange || '7d';
                }
              })
              .catch(() => {})
          );
        }
        if (!state.accountsState) {
          initJobs.push(
            getJson('/api/accounts')
              .then((accRes) => {
                state.accountsState = accRes;
                reconcileSelectedAccount();
                fetchedAccounts = true;
              })
              .catch(() => {})
          );
        }
        if (initJobs.length) await Promise.all(initJobs);
      }

      const accParam = encodeURIComponent(state.accountId || 'all');
      const inMini = isMiniModeActive();
      const sessionMods = getNeededSessionModules();
      if (inMini) {
        if (!sessionMods.includes('live-context')) sessionMods.push('live-context');
        if (!sessionMods.includes('cache-diagnostics')) sessionMods.push('cache-diagnostics');
      }
      const analyticsMods = inMini ? [] : getNeededAnalyticsModules();
      const needQuota = inMini || isModuleActiveForView('quota-budget') || Boolean(state.quotaDetails.resets || state.quotaDetails.switches);
      const tasks = [];
      const bgTasks = [];
      let bgUiDirty = false;
      let coreMinDataRev = Infinity;
      let coreRevCount = 0;
      let coreTaskTotal = 0;
      let coreTaskFailures = 0;
      const recordCoreDataRev = (d) => {
        if (d && Number.isFinite(Number(d.dataRev))) {
          coreMinDataRev = Math.min(coreMinDataRev, Number(d.dataRev));
          coreRevCount += 1;
        }
      };
      let syncPromise = null;
      // Non-critical metadata always runs in background so manual/auto refreshes
      // finish and render immediately once core session/analytics/quota payloads arrive.
      const pushSecondary = (p) => {
        bgTasks.push(p);
      };

      // Check live web-asset signature, server bootId & cross-session state revisions via
      // the single serialized sync entry (pure in-memory /api/health, never blocks main render).
      if (isBoot) {
        bgTasks.push(
          getJson('/api/health')
            .then((h) => {
              state.lastHealthCheckAt = Date.now();
              if (h?.bootId && !state.serverBootId) state.serverBootId = h.bootId;
              if (h?.assetSig) {
                handleServerAssetSig(h.assetSig, { allowAutoReload: true });
              }
            })
            .catch(() => {})
        );
      } else if (!skipSync) {
        // Defer data-rev commit until BOTH core data responses AND /api/health resolve so we
        // only skip follow-up refresh when core payloads provably covered healthDataRev.
        syncPromise = syncSharedStateFromServer({
          reason: userClickedRefresh ? 'manual' : 'poll',
          force: Boolean(userClickedRefresh),
          deferDataRev: true,
        });
        bgTasks.push(syncPromise);
      }

      if (!fetchedAccounts) {
        const prevAccSig = JSON.stringify([
          state.accountsState?.activeBySource || null,
          (state.accountsState?.accounts || []).map((a) => [a.id, a.name, a.color, a.tier, a.archivedAt]),
        ]);
        pushSecondary(
          getJson('/api/accounts')
            .then((d) => {
              const followedId = updateAccountsState(d);
              const nextAccSig = JSON.stringify([
                state.accountsState?.activeBySource || null,
                (state.accountsState?.accounts || []).map((a) => [a.id, a.name, a.color, a.tier, a.archivedAt]),
              ]);
              if (nextAccSig !== prevAccSig || followedId) {
                bgUiDirty = true;
              }
              if (followedId) {
                state.pendingManualRefresh = true;
                void saveConfigPatch({ defaultAccountId: followedId });
              }
            })
            .catch(() => {})
        );
      }

      if (sessionMods.length > 0) {
        const cid = encodeURIComponent(resolveConversationId());
        const mods = encodeURIComponent(sessionMods.join(','));
        coreTaskTotal += 1;
        tasks.push(
          getJson(`/api/session?conversationId=${cid}&modules=${mods}`)
            .then((d) => {
              recordCoreDataRev(d);
              state.session = d;
              state.sessionError = null;
            })
            .catch((e) => {
              coreTaskFailures += 1;
              state.sessionError = e.message;
            })
        );
        if (isStandaloneMode()) {
          const srcs = encodeURIComponent(getActiveSourcesList().join(','));
          const prevRecentSig = (state.recentSessions || []).map((s) => `${s.id}:${s.turnCount || 0}`).join(',');
          pushSecondary(
            getJson(`/api/sessions/recent?limit=15&sources=${srcs}&account=${accParam}`)
              .then((d) => {
                if (Array.isArray(d?.sessions)) {
                  state.recentSessions = d.sessions;
                  const nextRecentSig = d.sessions.map((s) => `${s.id}:${s.turnCount || 0}`).join(',');
                  if (nextRecentSig !== prevRecentSig) bgUiDirty = true;
                }
              })
              .catch(() => {})
          );
        }
      }

      if (analyticsMods.length > 0) {
        const srcs = encodeURIComponent(getActiveSourcesList().join(','));
        const mods = encodeURIComponent(analyticsMods.join(','));
        let qs = `range=${encodeURIComponent(state.rangeKey)}&sources=${srcs}&modules=${mods}&account=${accParam}&deviceScope=${encodeURIComponent(state.deviceScope || 'local_only')}`;
        const workspace = state.workspaceFilter;
        if (workspace) qs += `&workspace=${encodeURIComponent(workspace)}`;
        if (state.rangeKey === 'custom' && state.customFrom && state.customTo) {
          qs += `&from=${encodeURIComponent(state.customFrom)}&to=${encodeURIComponent(state.customTo)}`;
        }
        coreTaskTotal += 1;
        tasks.push(
          getJson(`/api/analytics?${qs}`)
            .then((d) => {
              if (workspace !== state.workspaceFilter) return;
              recordCoreDataRev(d);
              state.analytics = d;
              state.analyticsError = null;
            })
            .catch((e) => {
              if (workspace !== state.workspaceFilter) return;
              coreTaskFailures += 1;
              state.analyticsError = e.message;
            })
        );
      }

      if (inMini) {
        const srcs = encodeURIComponent(getActiveSourcesList().join(','));
        const cid = encodeURIComponent(resolveConversationId());
        coreTaskTotal += 1;
        tasks.push(
          getJson(`/api/mini-summary?account=${accParam}&sources=${srcs}&conversationId=${cid}`)
            .then((d) => {
              recordCoreDataRev(d);
              if (d && typeof d === 'object') state.miniSummary = d;
            })
            .catch(() => {
              coreTaskFailures += 1;
            })
        );
      }

      if (needQuota) {
        coreTaskTotal += 1;
        tasks.push(
          fetchCompactQuota()
            .then((d) => {
              if (d) recordCoreDataRev(d);
              else coreTaskFailures += 1;
            })
            .catch(() => {
              coreTaskFailures += 1;
            })
        );
      }

      {
        const prevPropSig = `${state.switchProposals?.proposal?.id || ''}|${state.switchProposals?.notice?.id || ''}|${state.switchProposals?.detectorState || ''}|${state.autoQuota?.msg || ''}`;
        pushSecondary(
          getJson('/api/accounts/switch-proposals')
            .then((d) => {
              if (applySwitchProposalsPayload(d)) {
                const nextPropSig = `${state.switchProposals?.proposal?.id || ''}|${state.switchProposals?.notice?.id || ''}|${state.switchProposals?.detectorState || ''}|${state.autoQuota?.msg || ''}`;
                if (nextPropSig !== prevPropSig) bgUiDirty = true;
              }
            })
            .catch(() => {})
        );
      }

      if (
        state.config.autoQuota?.enabled &&
        (needQuota || state.settingsOpen) &&
        (manual || Date.now() - state.autoQuota.lastFetchedAt > 60000)
      ) {
        const prevAqSig = `${state.autoQuota.data?.lastStatus || ''}|${state.autoQuota.data?.syncing ? 1 : 0}|${state.autoQuota.data?.lastSyncAt || 0}`;
        pushSecondary(
          getJson('/api/auto-quota/status')
            .then((d) => {
              state.autoQuota.data = d;
              state.autoQuota.lastFetchedAt = Date.now();
              const nextAqSig = `${d?.lastStatus || ''}|${d?.syncing ? 1 : 0}|${d?.lastSyncAt || 0}`;
              if (state.settingsOpen || nextAqSig !== prevAqSig) bgUiDirty = true;
            })
            .catch(() => {})
        );
      }

      if (isModuleActiveForView('model-cost') && !state.pricing.data && !state.pricing.prefetching) {
        state.pricing.prefetching = true;
        pushSecondary(
          getJson('/api/pricing')
            .then((d) => {
              if (!state.pricing.data) {
                state.pricing.data = d;
                if (state.settingsOpen || isCardExpandedForView('model-cost')) bgUiDirty = true;
              }
            })
            .catch(() => {})
            .finally(() => {
              state.pricing.prefetching = false;
            })
        );
      }

      if (manual || Date.now() - state.update.lastFetchedAt > 60000) {
        const prevUpdSig = `${state.update.data?.updateAvailable ? 1 : 0}|${state.update.data?.latestVersion || ''}|${state.update.data?.currentVersion || ''}`;
        pushSecondary(
          getJson('/api/update/status')
            .then((d) => {
              state.update.data = d;
              state.update.lastFetchedAt = Date.now();
              const nextUpdSig = `${d?.updateAvailable ? 1 : 0}|${d?.latestVersion || ''}|${d?.currentVersion || ''}`;
              if (nextUpdSig !== prevUpdSig || state.settingsOpen) bgUiDirty = true;
            })
            .catch(() => {})
        );
      }

      if (
        isModuleActiveForView('request-speed') &&
        isCardExpandedForView('request-speed') &&
        state.reqSpeed.tab === 'requests'
      ) {
        pushSecondary(
          fetchRequestsPage({ silent: true }).then(() => {
            bgUiDirty = true;
          })
        );
      }

      await Promise.all(tasks);
      state.lastUpdatedAt = Date.now();
      const allCoreSucceeded = coreTaskFailures === 0;
      const allCoreReportedRev =
        allCoreSucceeded && coreTaskTotal > 0 && coreRevCount === coreTaskTotal && Number.isFinite(coreMinDataRev);
      const isNewBootMark = Boolean(markBootId && markBootId !== state.syncedDataBootId);
      if (allCoreSucceeded && isNewBootMark) {
        state.serverBootId = markBootId;
        state.syncedDataBootId = markBootId;
        if (Number.isFinite(Number(markSyncedDataRev))) {
          state.syncedRevs.data = allCoreReportedRev
            ? Math.max(Number(markSyncedDataRev), coreMinDataRev)
            : Number(markSyncedDataRev);
        } else if (allCoreReportedRev) {
          state.syncedRevs.data = coreMinDataRev;
        }
        if (clearPendingFullResync) {
          state.pendingFullResync = false;
        }
      } else {
        if (allCoreReportedRev) {
          state.syncedRevs.data = Math.max(state.syncedRevs.data, coreMinDataRev);
        }
        if (allCoreSucceeded && Number.isFinite(Number(markSyncedDataRev))) {
          state.syncedRevs.data = Math.max(state.syncedRevs.data, Number(markSyncedDataRev));
        }
        if (allCoreSucceeded && clearPendingFullResync) {
          if (markBootId) {
            state.serverBootId = markBootId;
            state.syncedDataBootId = markBootId;
          }
          state.pendingFullResync = false;
        }
      }
      // Core data can advance even when the selected account's projection is unchanged.
      if (state.quotaOverview && overviewIsOlder(state.quotaOverview)) {
        invalidateQuotaOverview();
        if (state.accSwitchOpen) renderAccountSwitchPopover();
      }
      if (isMultiAccountActive() && state.accountId !== 'all') bgTasks.push(ensureQuotaOverviewByAccount());
      if (syncPromise) {
        syncPromise.then((syncRes) => {
          if (!syncRes || syncRes.reloaded || !syncRes.dataChanged) return;
          const hRev = Number(syncRes.healthDataRev);
          if (!Number.isFinite(hRev)) return;
          const hBoot = syncRes.bootId || '';
          const hRestarted = Boolean(hBoot && state.syncedDataBootId && hBoot !== state.syncedDataBootId);
          if (!hRestarted && allCoreReportedRev && coreMinDataRev >= hRev) {
            state.syncedRevs.data = Math.max(state.syncedRevs.data, hRev);
            if (hBoot) state.syncedDataBootId = hBoot;
            if (syncRes.canClearFullResync) state.pendingFullResync = false;
            return;
          }
          // Core payloads failed, missed dataRev on at least one endpoint, or carried an older
          // snapshot (< hRev): run one clean follow-up refresh started strictly after /api/health.
          if (state.refreshing) {
            state.pendingDataRefresh = true;
            if (hBoot && hBoot !== state.pendingSyncedBootId) {
              state.pendingSyncedDataRev = hRev;
              state.pendingSyncedBootId = hBoot;
            } else {
              state.pendingSyncedDataRev = Math.max(Number(state.pendingSyncedDataRev ?? -1), hRev);
            }
            if (syncRes.canClearFullResync) state.pendingClearFullResync = true;
          } else if (state.booted && document.visibilityState === 'visible') {
            void refreshAll(false, {
              skipSync: true,
              markSyncedDataRev: hRev,
              markBootId: hBoot,
              clearPendingFullResync: Boolean(syncRes.canClearFullResync),
            });
          }
        });
      }
      if (bgTasks.length > 0) {
        Promise.all(bgTasks).then(() => {
          if (state.booted && bgUiDirty) renderAll(true);
        });
      }
    } catch (err) {
      state.globalError = err.message || t('header.refreshFailed');
    } finally {
      state.refreshing = false;
      dom.btnRefresh.classList.remove('spinning');
      renderAll(!manual);
      if (state.pendingManualRefresh) {
        state.pendingManualRefresh = false;
        state.pendingDataRefresh = false;
        state.pendingSyncedDataRev = null;
        state.pendingSyncedBootId = '';
        state.pendingClearFullResync = false;
        refreshAll(true);
      } else if (state.pendingDataRefresh) {
        const nextMark = state.pendingSyncedDataRev;
        const nextBoot = state.pendingSyncedBootId || '';
        const nextClear = Boolean(state.pendingClearFullResync);
        state.pendingDataRefresh = false;
        state.pendingSyncedDataRev = null;
        state.pendingSyncedBootId = '';
        state.pendingClearFullResync = false;
        if (document.visibilityState === 'visible') {
          refreshAll(false, {
            skipSync: true,
            markSyncedDataRev: nextMark,
            markBootId: nextBoot,
            clearPendingFullResync: nextClear,
          });
        }
      }
    }
  }

  function resetRefreshTimer() {
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
    if (state.freshnessTimer) {
      clearInterval(state.freshnessTimer);
      state.freshnessTimer = null;
    }
    if (state.syncHeartbeatTimer) {
      clearInterval(state.syncHeartbeatTimer);
      state.syncHeartbeatTimer = null;
    }

    const sec = num(state.config.refreshSec, 30);
    if (document.visibilityState === 'visible') {
      if (sec > 0) {
        state.refreshTimer = setInterval(() => {
          if (document.visibilityState === 'visible') refreshAll(false);
        }, sec * 1000);
      }
      state.freshnessTimer = setInterval(updateFreshnessUI, 1000);
      // Lightweight in-memory /api/health heartbeat keeps side-by-side windows & cross-origin
      // Companion tabs aligned on latest assets, theme, mode, and config even if refreshSec is 0.
      state.syncHeartbeatTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && !state.refreshing) {
          void syncSharedStateFromServer({ reason: 'heartbeat' });
        }
      }, 5000);
    }
    updateFreshnessUI();
  }

  function tickLiveCacheFreshnessUI() {
    const lc = state.session?.found ? state.session.liveContext : null;
    if (!lc || !lc.lastReplyAtMs) return;
    const textEl = document.getElementById('live-reply-age');
    const pillEl = document.getElementById('live-cache-fresh-pill');
    if (!textEl && !pillEl) return;
    const info = evaluateLiveCacheFreshness(lc, Date.now());
    if (!info) return;
    if (textEl) {
      const nextText = t('ctx.lastReply', { time: info.replyTimeStr, age: info.ageStr });
      if (textEl.textContent !== nextText) textEl.textContent = nextText;
    }
    if (pillEl) {
      const nextCls = `pill ${info.cls} live-fresh-pill`;
      if (pillEl.className !== nextCls) pillEl.className = nextCls;
      if (pillEl.textContent !== info.label) pillEl.textContent = info.label;
      if (pillEl.dataset.tip !== info.tip) pillEl.setAttribute('data-tip', info.tip);
    }
  }

  function updateFreshnessUI() {
    tickLiveCacheFreshnessUI();
    const el = dom.freshness;
    const txt = dom.freshnessText;
    if (!el || !txt) return;
    el.classList.remove('paused', 'loading', 'error');

    if (state.refreshing) {
      el.classList.add('loading');
      txt.textContent = t('header.refreshing');
      return;
    }
    if (state.globalError) {
      el.classList.add('error');
      txt.textContent = t('header.error');
      return;
    }
    if (document.visibilityState !== 'visible') {
      el.classList.add('paused');
      txt.textContent = t('header.paused');
      return;
    }
    const sec = num(state.config.refreshSec, 30);
    if (sec === 0) {
      el.classList.add('paused');
      txt.textContent = state.lastUpdatedAt ? `${fmtRelTime(state.lastUpdatedAt)} · ${t('header.manual')}` : t('header.manual');
      return;
    }
    txt.textContent = state.lastUpdatedAt ? fmtRelTime(state.lastUpdatedAt) : t('header.pending');
  }

  async function ensureQuotaOverviewByAccount({ force = false } = {}) {
    if (!isMultiAccountActive()) return null;
    if (state.quotaOverview && overviewIsOlder(state.quotaOverview)) invalidateQuotaOverview();
    if (!force && Array.isArray(state.quotaOverview?.byAccount)) {
      return state.quotaOverview.byAccount;
    }
    if (!force && state.quotaOverviewInflight) return state.quotaOverviewInflight;
    const requestId = ++overviewRequestId;
    const task = getJson('/api/quota/anchors?account=all&compact=1')
      .then((d) => {
        if (requestId !== overviewRequestId || overviewIsOlder(d)) return null;
        state.quotaOverview = d.byAccount ? d : null;
        if (state.accSwitchOpen && state.quotaOverview) renderAccountSwitchPopover();
        if (state.settingsOpen) renderSettingsIfNotEditing();
        return d.byAccount;
      })
      .catch(() => null)
      .finally(() => {
        if (state.quotaOverviewInflight === task) state.quotaOverviewInflight = null;
      });
    state.quotaOverviewInflight = task;
    return state.quotaOverviewInflight;
  }

  async function reconcileServerRevs(
    revs,
    { reason = 'poll', skipDataRefresh = false, suppressRefresh = false, deferDataRev = false, bootId = '' } = {}
  ) {
    if (!revs || typeof revs !== 'object') return;
    const next = {
      config: Number(revs.config) || 0,
      uiState: Number(revs.uiState) || 0,
      accounts: Number(revs.accounts) || 0,
      data: Number(revs.data) || 0,
    };
    const prev = state.syncedRevs;
    const restarted = Boolean(
      state.pendingFullResync || (bootId && state.serverBootId && bootId !== state.serverBootId)
    );
    if (restarted) {
      state.pendingFullResync = true;
    } else if (bootId && !state.serverBootId) {
      state.serverBootId = bootId;
    }
    if (prev.config < 0 && prev.uiState < 0 && prev.accounts < 0 && prev.data < 0) {
      state.syncedRevs = next;
      if (bootId) {
        state.serverBootId = bootId;
        state.syncedDataBootId = bootId;
      }
      state.pendingFullResync = false;
      return;
    }

    const uiWriteBusy = Boolean(
      state.uiStatePendingPatch ||
        state.uiStatePersistTimer ||
        state.uiStateRetryTimer ||
        state.uiStateFailedPatch ||
        state.uiStatePatching
    );
    const configChanged = restarted || next.config !== prev.config;
    const uiStateChanged = (restarted || next.uiState !== prev.uiState) && !uiWriteBusy;
    const accountsChanged = restarted || next.accounts !== prev.accounts;
    const dataChanged = restarted || next.data !== prev.data;
    const quotaChanged = restarted || (dataChanged && next.data > Math.max(quotaDataRev, state.quotaData?.dataRev ?? -1));
    if (quotaChanged) {
      quotaDataRev = next.data;
      reloadOpenQuotaDetails();
      if (state.quotaDetails.resets) void loadQuotaDetail('resets');
      if (!accountsChanged && state.quotaDetails.switches) void loadQuotaDetail('switches');
    }
    if (accountsChanged || quotaChanged) {
      invalidateQuotaOverview();
      if (state.accSwitchOpen) renderAccountSwitchPopover();
    }

    if (!configChanged && !uiStateChanged && !accountsChanged && !dataChanged) {
      if (bootId) state.serverBootId = bootId;
      if (!uiWriteBusy) state.pendingFullResync = false;
      return;
    }

    let needRender = false;
    let needRefresh = false;
    const jobs = [];
    let syncedCfgRes = null;
    let syncedUiRes = null;
    let cfgOk = !configChanged;
    let uiOk = !uiStateChanged;
    let accOk = !accountsChanged;
    let dataOk = !dataChanged;

    if (configChanged) {
      const prevQuotaConfig = quotaConfigKey();
      const prevDataAffectingKey = JSON.stringify({
        modules: state.config.modules || {},
        sources: state.config.sources || {},
        obsGapBreakpointsSec: state.config.obsGapBreakpointsSec || [],
        defaultRange: state.config.defaultRange,
        defaultAccountId: state.config.defaultAccountId,
      });
      const prevRefreshSec = state.config.refreshSec;
      jobs.push(
        getJson('/api/config')
          .then((cfgRes) => {
            syncedCfgRes = cfgRes;
            normalizeConfigPayload(cfgRes);
            cfgOk = true;
            needRender = true;
            if (prevRefreshSec !== state.config.refreshSec) resetRefreshTimer();
            const nextDataAffectingKey = JSON.stringify({
              modules: state.config.modules || {},
              sources: state.config.sources || {},
              obsGapBreakpointsSec: state.config.obsGapBreakpointsSec || [],
              defaultRange: state.config.defaultRange,
              defaultAccountId: state.config.defaultAccountId,
            });
            if (prevQuotaConfig !== quotaConfigKey()) {
              invalidateQuotaOverview();
              if (!quotaChanged) reloadOpenQuotaDetails();
              needRefresh = true;
            }
            if (prevDataAffectingKey !== nextDataAffectingKey) {
              needRefresh = true;
            }
          })
          .catch(() => {
            cfgOk = false;
          })
      );
    }

    const uiSeqAtFetch = state.uiStateLocalSeq;
    if (uiStateChanged) {
      jobs.push(
        getJson('/api/ui-state')
          .then((uiRes) => {
            if (!uiRes || typeof uiRes !== 'object') return;
            if (
              state.uiStateLocalSeq !== uiSeqAtFetch ||
              state.uiStatePendingPatch ||
              state.uiStatePersistTimer ||
              state.uiStateRetryTimer ||
              state.uiStateFailedPatch ||
              state.uiStatePatching
            ) {
              return;
            }
            syncedUiRes = uiRes;
            uiOk = true;
          })
          .catch(() => {
            uiOk = false;
          })
      );
    }

    if (accountsChanged) {
      jobs.push(
        getJson('/api/accounts')
          .then((accRes) => {
            if (accRes && typeof accRes === 'object') {
              updateAccountsState(accRes, { accountsChanged });
              accOk = true;
              needRender = true;
            }
          })
          .catch(() => {
            accOk = false;
          })
      );
      jobs.push(fetchSwitchProposals({ silent: true }));
    }

    if (dataChanged) {
      dataOk = true;
      if (state.popout.open || state.settingsOpen) {
        jobs.push(fetchCompanionStatus({ syncDrafts: !state.popout.open }));
      }
      if (state.settingsOpen) {
        if (state.pricing.data) {
          jobs.push(
            getJson('/api/pricing')
              .then((d) => {
                if (d) {
                  state.pricing.data = d;
                  needRender = true;
                }
              })
              .catch(() => {})
          );
        }
        if (state.quotaEstimation.loaded) {
          jobs.push(fetchQuotaEstimationSettings({ silent: true }));
        }
        if (state.quotaPriors.data) {
          jobs.push(loadQuotaPriors({ silent: true }));
        }
      } else {
        // Invalidate cached settings-only payloads while drawer is closed so re-opening fetches fresh synced state
        state.pricing.data = null;
        state.quotaEstimation.loaded = false;
      }
    }

    if (jobs.length > 0) {
      await Promise.all(jobs);
    }

    // Apply uiState AFTER config so ui_state.json overrides any overlapping legacy config fields cleanly.
    if (
      syncedUiRes &&
      (state.uiStateLocalSeq !== uiSeqAtFetch ||
        state.uiStatePendingPatch ||
        state.uiStatePersistTimer ||
        state.uiStateRetryTimer ||
        state.uiStateFailedPatch ||
        state.uiStatePatching)
    ) {
      syncedUiRes = null;
      uiOk = false;
    }
    if (syncedUiRes) {
      const res = applyRestoredUiState(syncedUiRes, { fromCrossSessionSync: true });
      needRender = true;
      if (res?.dataChanged) needRefresh = true;
    } else if (syncedCfgRes && state.uiStateLoaded) {
      // Preserve loaded uiState fields if only config changed.
      applyRestoredUiState(state.uiState, { fromCrossSessionSync: false });
    }

    const effectiveSkipDataRefresh =
      deferDataRev || (typeof skipDataRefresh === 'function' ? Boolean(skipDataRefresh()) : Boolean(skipDataRefresh));
    const shouldRefreshData = effectiveSkipDataRefresh
      ? Boolean(accountsChanged || needRefresh)
      : Boolean(accountsChanged || dataChanged || needRefresh);
    const willTriggerDataRefresh = Boolean(!suppressRefresh && shouldRefreshData && state.booted);

    // Commit per-domain revision cursors ONLY for domains that succeeded, so transient
    // network errors retry cleanly on the next heartbeat/focus instead of dropping updates.
    // Whenever dataChanged triggers (or defers) a data refresh, defer committing syncedRevs.data
    // until the refresh's core requests actually succeed.
    const commitDataRev = (!deferDataRev && !willTriggerDataRefresh) || !dataChanged;
    state.syncedRevs = {
      config: cfgOk ? next.config : prev.config,
      uiState: !uiWriteBusy && uiOk ? next.uiState : prev.uiState,
      accounts: accOk ? next.accounts : prev.accounts,
      data: commitDataRev && dataOk ? next.data : prev.data,
    };
    const allNonDataDomainsOk = Boolean(cfgOk && (!uiWriteBusy && uiOk) && accOk && dataOk);
    if (allNonDataDomainsOk && commitDataRev) {
      if (bootId) {
        state.serverBootId = bootId;
        state.syncedDataBootId = bootId;
      }
      state.pendingFullResync = false;
    }

    if (syncedUiRes) {
      evaluateViewportWidth();
    }

    if ((accountsChanged || dataChanged) && isMultiAccountActive() && state.accountId !== 'all') {
      void ensureQuotaOverviewByAccount();
    }

    if (needRender && state.booted) {
      renderAll(true);
    }

    if (willTriggerDataRefresh) {
      const nextDataMark = dataChanged ? next.data : null;
      if (state.refreshing) {
        // Queue a clean data refresh after the currently active refresh finishes.
        state.pendingDataRefresh = true;
        if (Number.isFinite(Number(nextDataMark))) {
          if (bootId && bootId !== state.pendingSyncedBootId) {
            state.pendingSyncedDataRev = Number(nextDataMark);
            state.pendingSyncedBootId = bootId;
          } else {
            state.pendingSyncedDataRev = Math.max(Number(state.pendingSyncedDataRev ?? -1), Number(nextDataMark));
          }
        }
        if (allNonDataDomainsOk) state.pendingClearFullResync = true;
      } else if (document.visibilityState === 'visible') {
        void refreshAll(false, {
          skipSync: true,
          markSyncedDataRev: nextDataMark,
          markBootId: bootId || '',
          clearPendingFullResync: allNonDataDomainsOk,
        });
      }
    }
    return {
      dataChanged,
      healthDataRev: next.data,
      bootId: bootId || '',
      canClearFullResync: allNonDataDomainsOk,
    };
  }

  async function syncSharedStateFromServer({
    reason = 'sync',
    force = false,
    skipDataRefresh = false,
    suppressRefresh = false,
    deferDataRev = false,
  } = {}) {
    const emptyRes = { reloaded: false, dataChanged: false, healthDataRev: null, bootId: '', canClearFullResync: false };
    if (!state.booted) return emptyRes;
    const now = Date.now();
    if (!force && now - state.lastRevSyncAt < 350) return emptyRes;
    if (state.revSyncInflight) return state.revSyncInflight;
    state.lastRevSyncAt = now;
    state.revSyncInflight = getJson('/api/health')
      .then(async (h) => {
        state.lastHealthCheckAt = Date.now();
        if (h?.assetSig) {
          if (handleServerAssetSig(h.assetSig, { forceAutoReload: reason === 'manual', allowAutoReload: true })) {
            return { ...emptyRes, reloaded: true };
          }
        }
        if (h?.revs) {
          const rec = await reconcileServerRevs(h.revs, {
            reason,
            skipDataRefresh,
            suppressRefresh,
            deferDataRev,
            bootId: h.bootId || '',
          });
          return {
            reloaded: false,
            dataChanged: Boolean(rec?.dataChanged),
            healthDataRev: rec?.healthDataRev ?? null,
            bootId: rec?.bootId || h.bootId || '',
            canClearFullResync: Boolean(rec?.canClearFullResync),
          };
        }
        return emptyRes;
      })
      .catch(() => emptyRes)
      .finally(() => {
        state.revSyncInflight = null;
      });
    return state.revSyncInflight;
  }

  let _peerSyncTimer = null;
  function schedulePeerSync(reason = 'broadcast') {
    if (!state.booted) return;
    if (_peerSyncTimer) clearTimeout(_peerSyncTimer);
    _peerSyncTimer = setTimeout(() => {
      _peerSyncTimer = null;
      if (document.visibilityState === 'visible') {
        void syncSharedStateFromServer({ reason, force: true });
      }
    }, 120);
  }

  if (_syncChannel) {
    _syncChannel.addEventListener('message', (ev) => {
      const msg = ev?.data;
      if (!msg || msg.tabId === SYNC_TAB_ID) return;
      schedulePeerSync('broadcast');
    });
  }
  window.addEventListener('storage', (ev) => {
    if (ev.key !== SYNC_PING_STORAGE_KEY || !ev.newValue) return;
    try {
      const msg = JSON.parse(ev.newValue);
      if (msg && msg.tabId !== SYNC_TAB_ID) {
        schedulePeerSync('storage');
      }
    } catch {
      // ignore
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      evaluateViewportWidth();
      resetRefreshTimer();
      // Serialize shared-state sync before a single data refresh; deferDataRev ensures
      // syncedRevs.data only advances once the subsequent refreshAll core fetches succeed.
      void syncSharedStateFromServer({
        reason: 'visible',
        force: true,
        suppressRefresh: true,
        deferDataRev: true,
      }).then((res) => {
        if (!res?.reloaded && document.visibilityState === 'visible') {
          void refreshAll(false, {
            skipSync: true,
            markSyncedDataRev: res?.dataChanged ? res.healthDataRev : null,
            markBootId: res?.bootId || '',
            clearPendingFullResync: Boolean(res?.canClearFullResync),
          });
        }
      });
    } else {
      resetRefreshTimer();
    }
  });

  window.addEventListener('focus', () => {
    if (document.visibilityState === 'visible') {
      evaluateViewportWidth();
      void syncSharedStateFromServer({ reason: 'focus' });
    }
  });

  // =========================================================================
  // 9. Rendering: Static I18N & Header / Filter Bar
  // =========================================================================
  function applyStaticI18n() {
    const lang = getLang();
    if (document.documentElement.lang !== lang) {
      document.documentElement.lang = lang;
    }
    dom.appTitle.textContent = 'AGY Lens';
    dom.freshness.title = t('header.freshnessTitle');
    if (dom.refreshSelectWrap) {
      dom.refreshSelectWrap.title = t('header.refreshIntervalTitle');
    }
    dom.btnRefresh.title = t('header.refreshNow');
    dom.btnRefresh.setAttribute('aria-label', t('header.refreshNow'));
    dom.btnSettings.title = t('header.settingsTitle');
    dom.btnSettings.setAttribute('aria-label', t('header.settingsTitle'));
    if (dom.readonlyPill) {
      dom.readonlyPill.textContent = t('header.readonlyBadge');
      dom.readonlyPill.title = t('header.readonlyTitle');
    }
    if (dom.btnThemeToggle) {
      dom.btnThemeToggle.title = t('header.themeToggleTitle');
      dom.btnThemeToggle.setAttribute('aria-label', t('header.themeToggleTitle'));
    }
    if (dom.btnMiniToggle) {
      dom.btnMiniToggle.title = t('header.miniToggleTitle');
      dom.btnMiniToggle.setAttribute('aria-label', t('header.miniToggleTitle'));
    }
    if (dom.btnPopout) {
      dom.btnPopout.title = t('header.popoutTitle');
      dom.btnPopout.setAttribute('aria-label', t('header.popoutTitle'));
    }
    if (dom.obsCellPopover) {
      dom.obsCellPopover.setAttribute('aria-label', t('header.matrixPopoverAria'));
    }
    if (dom.quotaDetailPopover) {
      dom.quotaDetailPopover.setAttribute('aria-label', t('quota.popoverAria'));
    }
    if (dom.updatePopover) {
      dom.updatePopover.setAttribute('aria-label', t('header.updatePopoverAria'));
    }

    dom.rangePills.setAttribute('aria-label', t('header.rangeGroupAria'));
    const pillLabels = {
      today: t('header.rangeToday'),
      all: t('header.rangeAll'),
      custom: t('header.rangeCustom')
    };
    dom.rangePills.querySelectorAll('.range-pill').forEach((btn) => {
      const r = btn.dataset.range;
      if (pillLabels[r]) btn.textContent = pillLabels[r];
    });
    dom.sourcesBadge.title = t('header.sourcesBadgeTitle');
    dom.customFrom.setAttribute('aria-label', t('header.fromDateAria'));
    dom.customTo.setAttribute('aria-label', t('header.toDateAria'));
    dom.btnApplyCustom.textContent = t('header.apply');

    dom.emptyTitle.textContent = t('header.emptyTitle');
    dom.emptyDesc.textContent = t('header.emptyDesc');
    dom.btnOpenSettingsEmpty.textContent = t('header.openSettings');
    dom.settingsTitle.textContent = t('settings.title');
    dom.btnCloseSettings.title = t('settings.closeTitle');
    dom.btnCloseSettings.setAttribute('aria-label', t('settings.closeTitle'));
  }

  function getRefreshOptions() {
    return [
      { value: '0', label: t('header.off') },
      { value: '15', label: '15s' },
      { value: '30', label: '30s' },
      { value: '60', label: '60s' },
      { value: '300', label: '5m' }
    ];
  }

  function mapPlanTierClient(raw) {
    const s = String(raw || '').trim();
    if (!s) return 'unknown';
    const low = s.toLowerCase();
    if (['unknown', 'free', 'pro_trial', 'pro', 'ultra_5x', 'ultra_20x', 'custom'].includes(low)) return low;
    if (/ultra.*20\s*[x×]|\b20\s*[x×]\b/i.test(low)) return 'ultra_20x';
    if (/ultra.*5\s*[x×]|\b5\s*[x×]\b/i.test(low)) return 'ultra_5x';
    if (/trial/i.test(low)) return 'pro_trial';
    if (/\bpro\b/i.test(low)) return 'pro';
    if (/\b(free|plus)\b/i.test(low)) return 'free';
    return 'unknown';
  }

  function getFreshLatestIdentity() {
    const maxAgeMs = 30 * 60_000;
    const now = Date.now();
    const candidates = [state.switchProposals?.latestIdentity, state.lastDetectedIdentity].filter(
      (id) =>
        id &&
        typeof id === 'object' &&
        id.email &&
        Number.isFinite(Number(id.capturedAt)) &&
        now - Number(id.capturedAt) <= maxAgeMs &&
        now - Number(id.capturedAt) >= -60_000
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.capturedAt || 0) - Number(a.capturedAt || 0));
    return candidates[0];
  }

  function getRecentUnboundIdentity() {
    const snap = getFreshLatestIdentity();
    if (!snap || !snap.email) return null;
    const cleanEmail = String(snap.email).trim().toLowerCase();
    const accounts = Array.isArray(state.accountsState?.accounts) ? state.accountsState.accounts : [];
    const bound = accounts.some((a) => String(a.externalEmail || '').trim().toLowerCase() === cleanEmail);
    if (bound) return null;
    return {
      ...snap,
      email: cleanEmail,
      tier: snap.tier || mapPlanTierClient(snap.plan_tier)
    };
  }

  async function fetchAutoQuotaProviders() {
    const aq = state.autoQuota;
    if (aq.providersLoading) return;
    aq.providersLoading = true;
    try {
      const data = await getJson('/api/quota/auto/providers');
      if (data && Array.isArray(data.providers)) {
        aq.providersData = data;
      }
    } catch {
      // ignore transient provider fetch errors
    } finally {
      aq.providersLoading = false;
      renderSettingsIfNotEditing();
    }
  }

  function clearStaleProposalAutoQuotaMsg() {
    const aq = state.autoQuota;
    if (!aq || !aq.msg) return;
    if (aq.msg === t('autoQuota.syncPausedPendingSwitch')) {
      aq.msg = '';
      aq.msgTone = '';
    }
  }

  function applyProposalConfirmQuotaFeedback(res) {
    const aq = state.autoQuota;
    if (!aq) return;
    const qs = res?.quotaSync;
    if (qs && qs.ok) {
      const n = Array.isArray(qs.inserted) ? qs.inserted.length : 0;
      if (isMultiAccountActive() && qs.accountId) {
        const accName = getAccountDisplayName(qs.accountId);
        aq.msg =
          n > 0
            ? t('autoQuota.syncOkInsertedAcc', { n, acc: accName })
            : t('autoQuota.syncOkUnchangedAcc', { acc: accName });
      } else {
        aq.msg = n > 0 ? t('autoQuota.syncOkInserted', { n }) : t('autoQuota.syncOkUnchanged');
      }
      aq.msgTone = 'ok';
      if (typeof fetchAutoQuotaStatus === 'function') {
        void fetchAutoQuotaStatus({ silent: true });
      }
    } else {
      clearStaleProposalAutoQuotaMsg();
    }
  }

  function applySwitchProposalsPayload(d) {
    if (!d || typeof d !== 'object') return false;
    state.switchProposals = {
      proposal: d.proposal || null,
      notice: d.notice || null,
      latestIdentity: d.latestIdentity || null,
      detectorState: d.detectorState || 'NORMAL',
      lastFetchedAt: Date.now()
    };
    if (!d.proposal) {
      clearStaleProposalAutoQuotaMsg();
    }
    if (d.latestIdentity?.email) {
      state.lastDetectedIdentity = d.latestIdentity;
    }
    if (state.proposalModal.open && state.proposalModal.proposalId) {
      const nextId = d.proposal?.id || '';
      const nextObsAt = Number(d.proposal?.observedAt || 0);
      const snapObsAt = Number(state.proposalModal.proposalSnapshot?.observedAt || 0);
      const nextRev = Number(d.proposal?.revision || 1);
      const snapRev = Number(state.proposalModal.proposalSnapshot?.revision || 1);
      if (nextId !== state.proposalModal.proposalId || nextObsAt !== snapObsAt || nextRev !== snapRev) {
        state.proposalModal.staleProposal = true;
        renderSwitchProposalModal();
      }
    }
    return true;
  }

  async function fetchSwitchProposals({ silent = false } = {}) {
    try {
      const d = await getJson('/api/accounts/switch-proposals');
      if (applySwitchProposalsPayload(d)) {
        if (!silent) {
          renderSwitchBanners();
          renderSettingsIfNotEditing();
        }
      }
    } catch {
      // ignore transient errors
    }
  }

  function dropdownScopeOf(id) {
    if (!id) return '';
    if (id.startsWith('hdr-')) return 'header';
    if (id.startsWith('set-') || id.startsWith('acc-merge-')) return 'settings';
    if (id.startsWith('prop-')) return 'modal';
    return 'grid';
  }

  function rerenderDropdownScope(scope) {
    if (scope === 'header') renderHeader();
    else if (scope === 'settings') renderSettings();
    else if (scope === 'modal') renderSwitchProposalModal();
    else if (scope === 'grid') renderGrid();
  }

  function toggleCustomDropdown(id) {
    const prev = state.openDropdown;
    const prevScope = dropdownScopeOf(prev);
    const next = prev === id ? '' : id;
    const nextScope = dropdownScopeOf(next);
    state.openDropdown = next;
    if (prevScope && prevScope !== nextScope) rerenderDropdownScope(prevScope);
    if (nextScope) rerenderDropdownScope(nextScope);
    else if (prevScope) rerenderDropdownScope(prevScope);
  }

  function closeCustomDropdown() {
    if (!state.openDropdown) return false;
    const prevScope = dropdownScopeOf(state.openDropdown);
    state.openDropdown = '';
    if (prevScope) rerenderDropdownScope(prevScope);
    return true;
  }

  function renderCustomDropdown({
    id,
    label,
    dotColor = '',
    items = [],
    activeVal = '',
    pickAction,
    alignRight = false,
    small = false,
    dropUp = false,
    fullWidth = false,
    ghost = false,
    mono = false,
    compact = false,
    ariaLabel = '',
    title = '',
    extraData = null,
    disabled = false
  }) {
    const isOpen = !disabled && state.openDropdown === id;
    const checkSvg =
      '<svg class="icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>';
    const extraAttrs = extraData
      ? Object.entries(extraData)
          .map(([k, v]) => ` data-${esc(k)}="${esc(v)}"`)
          .join('')
      : '';
    const menuCls = [
      'req-dd-menu',
      alignRight ? 'right' : '',
      dropUp ? 'up' : '',
      compact || small ? 'compact' : '',
      fullWidth ? 'full' : '',
      mono ? 'mono' : ''
    ]
      .filter(Boolean)
      .join(' ');
    const triggerCls = [
      'req-dd-trigger',
      small ? 'sm' : '',
      fullWidth ? 'full' : '',
      ghost ? 'ghost' : '',
      mono ? 'mono' : '',
      isOpen ? 'open' : ''
    ]
      .filter(Boolean)
      .join(' ');
    const menuHtml = isOpen
      ? `<div class="${menuCls}" role="listbox">
           ${items
             .map((it) => {
               const sel = String(it.value) === String(activeVal);
               const dotHtml = it.dotColor
                 ? `<span class="acc-dot" style="background:${safeColor(it.dotColor)}"></span>`
                 : '';
               const tipAttr = it.tip ? ` data-tip="${esc(it.tip)}"` : '';
               return `<button type="button" class="req-dd-item ${sel ? 'active' : ''}" role="option" aria-selected="${sel}" data-action="${esc(pickAction)}" data-value="${esc(it.value)}"${extraAttrs}${tipAttr}>
                 <span class="req-dd-item-main">${dotHtml}<span class="truncate">${esc(it.label)}</span></span>
                 ${sel ? checkSvg : ''}
               </button>`;
             })
             .join('')}
         </div>`
      : '';
    const trigDotHtml = dotColor
      ? `<span class="acc-dot" style="background:${safeColor(dotColor)}"></span>`
      : '';
    const ariaAttr = ariaLabel ? ` aria-label="${esc(ariaLabel)}"` : '';
    const titleAttr = title ? ` title="${esc(title)}"` : '';
    const disabledAttr = disabled ? ' disabled' : '';
    return `
      <div class="req-dd-wrap ${fullWidth ? 'full' : ''}" data-stop-card>
        <button type="button" class="${triggerCls}" data-action="toggle-custom-dd" data-dd="${esc(id)}" aria-haspopup="listbox" aria-expanded="${isOpen}"${ariaAttr}${titleAttr}${disabledAttr}>
          <span class="req-dd-item-main">${trigDotHtml}<span class="truncate">${esc(label)}</span></span>
          <svg class="icon req-dd-chev" width="10" height="10" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
        </button>
        ${menuHtml}
      </div>
    `;
  }

  function renderHeader(isBackground = false) {
    applyStaticI18n();
    updateThemeToggleBtn();
    const isMini = syncViewModeLayout();
    if (isMini) {
      renderAccountBar();
      renderUpdateUI();
      renderSwitchBanners();
      return;
    }

    const sec = String(num(state.config.refreshSec, 30));
    if (dom.refreshSelectWrap && !(isBackground && state.openDropdown === 'hdr-refresh')) {
      const refreshOpts = getRefreshOptions();
      const curRefresh = refreshOpts.find((o) => o.value === sec) || refreshOpts[2];
      dom.refreshSelectWrap.innerHTML = renderCustomDropdown({
        id: 'hdr-refresh',
        label: curRefresh.label,
        items: refreshOpts,
        activeVal: sec,
        pickAction: 'pick-refresh-sec',
        alignRight: true,
        ghost: true,
        compact: true,
        ariaLabel: t('header.refreshIntervalAria'),
        title: t('header.refreshIntervalTitle')
      });
    }
    updateFreshnessUI();

    const showAnalyticsBar = hasAnyAnalyticsModule();
    dom.rangeBar.classList.toggle('hidden', !showAnalyticsBar);
    dom.customRangeRow.classList.toggle(
      'hidden',
      !showAnalyticsBar || state.rangeKey !== 'custom'
    );

    if (showAnalyticsBar) {
      const path = state.workspaceFilter;
      dom.workspaceFilter.classList.toggle('hidden', !path);
      if (path) {
        const local = state.analytics?.syncMeta?.remoteExcludedByWorkspace ? t('cost.wsLocal') : '';
        dom.workspaceFilter.title = path;
        dom.workspaceFilter.setAttribute('aria-label', [t('cost.wsClear'), path, local].filter(Boolean).join(' · '));
        dom.workspaceFilter.innerHTML = `
          <svg class="icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3h5l1.5 2h6.5v8h-13z"/></svg>
          <span class="truncate">${esc(baseName(path))}</span>
          ${local ? `<span class="workspace-local">${esc(local)}</span>` : ''}
          <span aria-hidden="true">×</span>`;
      }
      const pills = dom.rangeBar.querySelectorAll('.range-pill');
      pills.forEach((p) => {
        p.classList.toggle('active', p.dataset.range === state.rangeKey);
      });

      const dOn = Boolean(state.config.sources?.desktop);
      const cOn = Boolean(state.config.sources?.cli);
      if (dOn && cOn) dom.sourcesBadge.textContent = t('header.sourcesBoth');
      else if (dOn) dom.sourcesBadge.textContent = t('header.sourcesDesktop');
      else if (cOn) dom.sourcesBadge.textContent = t('header.sourcesCli');
      else dom.sourcesBadge.textContent = t('header.sourcesNone');
    }

    const globalErrMsg =
      state.globalError ||
      (state.uiStateSaveError ? `${t('layout.saveFailed')} (${state.uiStateSaveError})` : '');
    if (globalErrMsg) {
      dom.globalBanner.textContent = globalErrMsg;
      dom.globalBanner.classList.remove('hidden');
    } else {
      dom.globalBanner.classList.add('hidden');
    }

    renderAccountBar();
    renderUpdateUI();
    renderSwitchBanners();
  }

  function setAccountFilterLocal(nextAcc) {
    state.userChangedAccount = true;
    state.accountId = nextAcc;
    syncQuotaAccount();
    if (state.config) {
      state.config.defaultAccountId = nextAcc;
    }
    if (state.uiState) {
      state.uiState.selectedAccountFilter = nextAcc;
    }
    if (nextAcc !== 'all') {
      state.quotaForm.accountId = nextAcc;
    }
    if (isStandaloneMode()) {
      state.selectedConversationId = '';
    }
    state.sessionAccMenuOpen = false;
    state.sessionSwitchPreview = null;
    state.sessionAccError = '';
    state.selectedDay = null;
    state.quotaFormOpen = null;
    state.quotaNearSwitchWarn = null;
    state.reqSpeed.model = 'all';
    state.reqSpeed.page = 1;
    state.reqSpeed.expandedKey = '';
  }

  async function applyAccountFilter(nextAcc, { persist = true, refresh = true } = {}) {
    if (!nextAcc || nextAcc === state.accountId) return false;
    setAccountFilterLocal(nextAcc);
    renderHeader();
    renderGrid();
    if (persist) {
      // Single-path write: server mirrors defaultAccountId -> ui_state.selectedAccountFilter atomically.
      await saveConfigPatch({ defaultAccountId: nextAcc });
    }
    if (refresh) {
      await refreshAll(true);
    }
    return true;
  }

  function updateAccountsState(nextSt, { switchScope = null, accountsChanged = false } = {}) {
    const prevSt = state.accountsState;
    const mergedSt =
      nextSt && typeof nextSt === 'object' && !nextSt.settings && prevSt?.settings
        ? { ...nextSt, settings: prevSt.settings }
        : nextSt;
    const followId = resolveAutoFollowAccountOnSwitch(prevSt, mergedSt, state.accountId, switchScope);
    if (state.quotaDetails.switches && (accountsChanged || prevSt?.totalSwitchesCount !== mergedSt?.totalSwitchesCount)) {
      void loadQuotaDetail('switches');
    }
    state.accountsState = mergedSt;
    if (followId && followId !== state.accountId) {
      setAccountFilterLocal(followId);
    }
    reconcileSelectedAccount();
    return followId;
  }

  async function refreshAccountsState({ switchScope = null } = {}) {
    try {
      const d = await getJson('/api/accounts');
      if (d) {
        const followedId = updateAccountsState(d, { switchScope, accountsChanged: true });
        if (followedId) {
          void saveConfigPatch({ defaultAccountId: followedId });
        }
        renderAccountBar();
        renderSettingsIfNotEditing();
        void fetchAll({ silent: true, force: true });
      }
      return d;
    } catch {
      return null;
    }
  }

  function renderAccountBar() {
    if (!dom.accountBar) return;
    const multi = isMultiAccountActive();
    const hasPeers = Boolean(syncUiRef && syncUiRef.getActivePeers().length > 0);
    const showSources = hasAnyAnalyticsModule();
    const showBar = multi || hasPeers || showSources;
    dom.accountBar.classList.toggle('hidden', !showBar);
    dom.accountBar.classList.toggle('is-compact-only', !multi);
    const leftWrap = dom.accountBar.querySelector('.account-bar-left');
    if (leftWrap) leftWrap.classList.toggle('hidden', !multi);
    if (dom.btnAccountSwitch) dom.btnAccountSwitch.classList.toggle('hidden', !multi);
    if (dom.sourcesBadge) dom.sourcesBadge.classList.toggle('hidden', !showSources);
    if (!multi) {
      if (state.accSwitchOpen) {
        state.accSwitchOpen = false;
        renderAccountSwitchPopover();
      }
      if (state.accFilterOpen) {
        state.accFilterOpen = false;
        renderAccountFilterMenu();
      }
      return;
    }

    const st = state.accountsState;
    if (dom.btnAccountFilter) {
      dom.btnAccountFilter.title = t('accounts.filterTitle');
      dom.btnAccountFilter.setAttribute('aria-label', t('accounts.filterAria'));
      dom.btnAccountFilter.setAttribute('aria-expanded', state.accFilterOpen ? 'true' : 'false');
      dom.btnAccountFilter.classList.toggle('open', state.accFilterOpen);
    }
    if (dom.accountFilterLabel) {
      const curAcc = state.accountId !== 'all' ? getAccountById(state.accountId) : null;
      dom.accountFilterLabel.textContent =
        state.accountId === 'all'
          ? t('accounts.allAccounts')
          : `${getAccountDisplayName(state.accountId)}${curAcc?.archivedAt != null ? ` (${t('accounts.archivedTag')})` : ''}`;
    }
    if (dom.accountFilterDot) {
      if (state.accountId === 'all') {
        dom.accountFilterDot.className = 'acc-dot all';
        dom.accountFilterDot.style.background = '';
      } else {
        const curAcc = getAccountById(state.accountId);
        dom.accountFilterDot.className = 'acc-dot';
        dom.accountFilterDot.style.background = safeColor(curAcc?.color);
      }
    }
    if (dom.accountActiveSummary) {
      const cliId = st.activeBySource?.cli || 'default';
      const deskId = st.activeBySource?.desktop || 'default';
      const cliName = getAccountDisplayName(cliId);
      const deskName = getAccountDisplayName(deskId);
      const jumpSvg =
        '<svg class="icon acc-jump-ico" width="9" height="9" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg>';
      if (cliId === deskId) {
        const label = t('accounts.activeBoth', { name: cliName });
        const cliAcc = getAccountById(cliId);
        if (state.accountId === cliId) {
          dom.accountActiveSummary.innerHTML = `
            <span class="acc-active-tag">
              <span class="acc-dot" style="background:${safeColor(cliAcc?.color)}" aria-hidden="true"></span>
              <span class="truncate">${esc(label)}</span>
            </span>
          `;
        } else {
          const tip = t('accounts.jumpActiveTitle', { name: cliName });
          dom.accountActiveSummary.innerHTML = `
            <button type="button" class="acc-active-jump" data-action="jump-active-account" data-account-id="${esc(cliId)}" title="${esc(tip)}" aria-label="${esc(tip)}">
              <span class="acc-dot" style="background:${safeColor(cliAcc?.color)}" aria-hidden="true"></span>
              <span class="truncate">${esc(label)}</span>
              ${jumpSvg}
            </button>
          `;
        }
      } else {
        const renderSplitPart = (prefix, id, name) => {
          const text = `${prefix}: ${name}`;
          const acc = getAccountById(id);
          if (state.accountId === id) {
            return `
              <span class="acc-active-tag compact">
                <span class="acc-dot" style="background:${safeColor(acc?.color)}" aria-hidden="true"></span>
                <span class="truncate">${esc(text)}</span>
              </span>
            `;
          }
          const tip = t('accounts.jumpActiveTitle', { name });
          return `
            <button type="button" class="acc-active-jump compact" data-action="jump-active-account" data-account-id="${esc(id)}" title="${esc(tip)}" aria-label="${esc(tip)}">
              <span class="acc-dot" style="background:${safeColor(acc?.color)}" aria-hidden="true"></span>
              <span class="truncate">${esc(text)}</span>
              ${jumpSvg}
            </button>
          `;
        };
        dom.accountActiveSummary.innerHTML = `
          <span class="acc-active-split">
            ${renderSplitPart('CLI', cliId, cliName)}
            <span class="acc-active-sep" aria-hidden="true">·</span>
            ${renderSplitPart('IDE', deskId, deskName)}
          </span>
        `;
      }
    }
    if (dom.btnAccountSwitch) {
      dom.btnAccountSwitch.textContent = t('accounts.switchBtn');
      dom.btnAccountSwitch.title = t('accounts.switchTitle');
      dom.btnAccountSwitch.classList.toggle('hidden', isReadOnlyMode());
      dom.btnAccountSwitch.setAttribute('aria-expanded', state.accSwitchOpen ? 'true' : 'false');
    }
    if (state.accFilterOpen) renderAccountFilterMenu();
  }

  function positionAccountFilterMenu() {
    const menu = dom.accountFilterMenu;
    if (!menu || menu.classList.contains('hidden')) return;
    const anchor = dom.btnAccountFilter;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = menu.getBoundingClientRect();
    let top = 56;
    let left = 12;
    if (anchor && !anchor.classList.contains('hidden')) {
      const r = anchor.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        top = r.bottom + 5;
        left = r.left;
      }
    }
    if (left + rect.width > vw - 10) left = Math.max(10, vw - rect.width - 10);
    if (left < 10) left = 10;
    if (top + rect.height > vh - 10) top = Math.max(10, vh - rect.height - 10);
    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
  }

  function renderAccountFilterMenu() {
    const menu = dom.accountFilterMenu;
    if (!menu) return;
    if (!state.accFilterOpen || !isMultiAccountActive()) {
      menu.classList.add('hidden');
      if (dom.btnAccountFilter) {
        dom.btnAccountFilter.classList.remove('open');
        dom.btnAccountFilter.setAttribute('aria-expanded', 'false');
      }
      return;
    }

    const st = state.accountsState;
    const activeAccounts = Array.isArray(st.activeAccounts) ? st.activeAccounts : [];
    const archivedAccounts = (Array.isArray(st.accounts) ? st.accounts : []).filter((a) => a.archivedAt !== null);
    const cliAct = st.activeBySource?.cli;
    const deskAct = st.activeBySource?.desktop;
    const curVal = state.accountId || 'all';

    const checkSvg =
      '<svg class="icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>';

    const renderItem = (id, name, dotHtml, tags = [], isArchived = false) => {
      const isSelected = curVal === id;
      return `
        <button type="button" class="acc-menu-item ${isSelected ? 'active' : ''}" role="option" aria-selected="${isSelected}" data-action="pick-account-filter" data-account-id="${esc(id)}">
          <span class="acc-menu-item-left">
            ${dotHtml}
            <span class="truncate" ${isArchived ? 'style="opacity:0.7"' : ''}>${esc(name)}</span>
          </span>
          <span class="acc-menu-item-right">
            ${tags.map((tg) => `<span class="pill xs outline">${esc(tg)}</span>`).join('')}
            ${isArchived ? `<span class="pill xs warn">${esc(t('accounts.archivedTag'))}</span>` : ''}
            ${isSelected ? checkSvg : ''}
          </span>
        </button>
      `;
    };

    const items = [
      renderItem('all', t('accounts.allAccounts'), '<span class="acc-dot all"></span>')
    ];
    for (const a of activeAccounts) {
      const tags = [];
      if (cliAct === a.id && deskAct === a.id) tags.push('CLI+IDE');
      else {
        if (cliAct === a.id) tags.push('CLI');
        if (deskAct === a.id) tags.push('IDE');
      }
      items.push(
        renderItem(a.id, a.name, `<span class="acc-dot" style="background:${safeColor(a.color)}"></span>`, tags, false)
      );
    }
    if (archivedAccounts.length > 0) {
      items.push('<div class="acc-menu-sep"></div>');
      for (const a of archivedAccounts) {
        items.push(
          renderItem(a.id, a.name, `<span class="acc-dot" style="background:${safeColor(a.color)};opacity:0.55"></span>`, [], true)
        );
      }
    }
    items.push(
      `<div class="acc-menu-sep"></div>
       <button type="button" class="acc-menu-footer" data-action="open-settings-from-acc-menu">${esc(t('accounts.manageAccounts'))}</button>`
    );

    menu.innerHTML = items.join('');
    menu.classList.remove('hidden');
    if (dom.btnAccountFilter) {
      dom.btnAccountFilter.classList.add('open');
      dom.btnAccountFilter.setAttribute('aria-expanded', 'true');
    }
    positionAccountFilterMenu();
  }

  function positionAccountSwitchPopover() {
    const pop = dom.accountSwitchPopover;
    if (!pop || pop.classList.contains('hidden')) return;
    const anchor = dom.btnAccountSwitch;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popRect = pop.getBoundingClientRect();
    let top = 56;
    let left = Math.max(10, vw - popRect.width - 12);
    if (anchor && !anchor.classList.contains('hidden')) {
      const r = anchor.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        top = r.bottom + 6;
        left = r.right - popRect.width;
      }
    }
    if (left + popRect.width > vw - 10) left = vw - popRect.width - 10;
    if (left < 10) left = 10;
    if (top + popRect.height > vh - 10) top = Math.max(10, vh - popRect.height - 10);
    pop.style.top = `${Math.round(top)}px`;
    pop.style.left = `${Math.round(left)}px`;
  }

  function formatDetectStep1Reason(step1) {
    if (!step1) return '';
    const accName = step1.targetAccount?.name || (step1.targetAccountId ? getAccountDisplayName(step1.targetAccountId) : '');
    switch (step1.kind) {
      case 'email_match':
        return t('accounts.detectRecReasonEmailMatch', { acc: accName });
      case 'same_account':
        return t('accounts.detectRecReasonSameAccount', { acc: accName });
      case 'new_email':
        return t('accounts.detectRecReasonNewEmail', { email: step1.email || '' });
      case 'fingerprint_high':
        return t('accounts.detectRecReasonFpHigh', { acc: accName });
      case 'fingerprint_medium':
        return t('accounts.detectRecReasonFpMed', { acc: accName });
      case 'idle_uncertain':
        return t('accounts.detectRecReasonIdleUncertain');
      case 'anomaly_unknown':
        return t('accounts.detectRecReasonAnomalyUnknown');
      default:
        return '';
    }
  }

  function formatDetectCandidateLabel(cand) {
    if (!cand) return '';
    const timeStr = fmtResetClock(cand.ts);
    if (cand.kind === 'detect_time') return t('accounts.detectRecCandidateNow', { time: timeStr });
    return t('accounts.detectRecCandidateFirst', { time: timeStr });
  }

  function renderAccountSwitchTarget(a, summaries, mode, { detected, recommended }) {
    const selected = state.accSwitchForm.accountId === a.id;
    const active = state.accountsState.activeBySource;
    const sources = [active?.cli === a.id && t('source.cli'), active?.desktop === a.id && t('accounts.targetIde')]
      .filter(Boolean).join('+');
    const tier = a.tier && a.tier !== 'unknown' ? t(`accounts.tiers.${a.tier}`) : '';
    const tip = [
      [a.name, detected && t('accounts.targetDetected'), recommended && t('accounts.targetRecommended')].filter(Boolean).join(' · '),
      [a.externalEmail !== a.name && a.externalEmail, tier].filter(Boolean).join(' · '),
      t('accounts.targetQuota', { mode: t(`accounts.targetMode.${mode}`) }),
    ];
    const now = Date.now();
    let lastAnchor = 0;
    let nextReset = Infinity;
    let hasReset = false;
    let awaitingActivity = false;
    const pools = ['gemini', '3p'].map((pool) => {
      const label = t(pool === 'gemini' ? 'accounts.targetGemini' : 'accounts.target3p');
      const name = pool === 'gemini' ? poolLabel(pool) : t('quota.pool3p');
      let tightest = null;
      for (const win of ['7d', '5h']) {
        const s = summaries.find((item) => item.pool === pool && item.windowType === win);
        const anchor = s?.latestAnchor;
        lastAnchor = Math.max(lastAnchor, num(anchor?.capturedAt));
        const idle = s?.cycleState === 'awaiting_activity';
        const metrics = quotaUi.resolveSwitchTrackMetrics(s, mode);
        if (metrics?.effRem != null && (!tightest || metrics.effRem < tightest.effRem)) tightest = metrics;
        const resetAt = s?.cycleResetAt ?? (s?.cycleExpired
          ? s.officialResetAt ?? s.prevCycleWindowEnd
          : anchor?.effectiveResetAt ?? anchor?.resetAt);
        if (idle) awaitingActivity = true;
        else if (resetAt > now) nextReset = Math.min(nextReset, resetAt);
        else if (resetAt) hasReset = true;
        const detail = idle && (!resetAt || resetAt > now) ? t('quota.statusReset')
          : resetAt ? t('quota.resetAt', { time: fmtTimeShort(resetAt) }) : '';
        const pace = quotaUi.formatPacing(s);
        tip.push([`${name} ${win}`, metrics?.pctDisplay || '—', detail].filter(Boolean).join(' · '));
        if (pace && (metrics || pace.eta)) tip.push(pace.label);
        if (pace?.eta) tip.push(pace.eta);
      }
      const pct = tightest ? Math.round(mode === 'used' ? 100 - tightest.effRem : tightest.effRem) : null;
      const health = tightest?.healthCls || 'muted';
      return `<span class="acc-switch-pool">
        <span>${esc(label)}</span>
        <span class="acc-switch-track">${pct == null ? '' : `<span class="acc-mini-fill ${health}" style="width:${pct}%"></span>`}</span>
        <span class="acc-mini-pct ${health}">${pct == null ? '—' : `${pct}%`}</span>
      </span>`;
    });
    if (lastAnchor) tip.push(t('accounts.targetAnchorAge', { ago: fmtRelTime(lastAnchor) }));
    const showReset = awaitingActivity || (hasReset && !Number.isFinite(nextReset));
    const reset = showReset ? t('quota.statusReset')
      : Number.isFinite(nextReset) ? quotaUi.fmtDurationCompact(nextReset - now) : '';
    const description = esc(tip.filter(Boolean).join('\n'));
    return `<button type="button" class="acc-target-chip acc-switch-target${selected ? ' active' : ''}${recommended ? ' recommended' : ''}" role="radio" aria-checked="${selected}" data-action="set-acc-sw-target" data-account-id="${esc(a.id)}"
        data-tip="${description}" data-tip-anchor="1" aria-description="${description}">
      <span class="acc-switch-identity">
        <span class="acc-dot" style="background:${safeColor(a.color)}"></span>
        <span class="truncate">${esc(a.name)}</span>
        ${sources ? `<span class="acc-switch-source">${esc(sources)}</span>` : ''}
        ${detected ? `<span class="acc-switch-tag">${esc(t('accounts.targetDetected'))}</span>` : ''}
        ${recommended ? `<span class="acc-switch-tag ok">${esc(t('accounts.targetRec'))}</span>` : ''}
        ${selected ? '<svg class="icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>' : ''}
        ${reset ? `<span class="acc-switch-reset num${showReset ? ' ok' : ''}">↻ ${esc(reset)}</span>` : ''}
      </span>
      <span class="acc-switch-pools num">${pools.join('')}</span>
    </button>`;
  }

  function renderAccountSwitchPopover() {
    const pop = dom.accountSwitchPopover;
    if (!pop) return;
    if (!state.accSwitchOpen || !state.accountsState || isReadOnlyMode()) {
      pop.classList.add('hidden');
      if (dom.btnAccountSwitch) dom.btnAccountSwitch.setAttribute('aria-expanded', 'false');
      return;
    }

    const st = state.accountsState;
    const activeAccounts = Array.isArray(st.activeAccounts) ? st.activeAccounts : [];
    const f = state.accSwitchForm;
    const scrollTop = pop.querySelector('.acc-switch-targets')?.scrollTop || 0;
    if (isMultiAccountActive()) {
      if (pop.classList.contains('hidden') &&
          (state.accountId !== 'all' || state.quotaOverview?.dataRev !== state.quotaData?.dataRev)) {
        invalidateQuotaOverview();
      }
      void ensureQuotaOverviewByAccount();
    }
    const overview = state.quotaOverview || (state.quotaOverviewInflight ? null : state.quotaData);
    const byAccount = overview?.byAccount;
    const recInfo = quotaUi.readRecommendation(overview);
    const mode = state.config.quotaDisplayMode === 'used' ? 'used' : 'remaining';
    if (!f.accountId || !activeAccounts.some((a) => a.id === f.accountId)) {
      const cliCur = st.activeBySource?.cli;
      const bestNonCur =
        [recInfo.bestGeminiId, recInfo.best3pId].find(
          (id) => id && id !== cliCur && activeAccounts.some((a) => a.id === id)
        ) || '';
      const alt = (bestNonCur ? activeAccounts.find((a) => a.id === bestNonCur) : null) ||
        activeAccounts.find((a) => a.id !== cliCur) ||
        activeAccounts[0];
      f.accountId = alt ? alt.id : 'default';
    }
    if (f.timeMode === 'custom' && !f.customAt) {
      f.customAt = toDatetimeLocalValue(Date.now());
    }

    const cliAcc = getAccountById(st.activeBySource?.cli || 'default');
    const deskAcc = getAccountById(st.activeBySource?.desktop || 'default');
    const cliSw = st.activeSwitchBySource?.cli;
    const deskSw = st.activeSwitchBySource?.desktop;

    const detRes = f.detectResult;
    const det = detRes?.detection || null;
    const detTargetId = det?.step1?.targetAccountId || '';
    let detectBoxHtml = '';
    if (detRes && det) {
      const snap = detRes.identitySnapshot;
      const reasonStr = formatDetectStep1Reason(det.step1);
      const step2 = det.step2;
      let timeLine = '';
      let candHtml = '';
      if (step2) {
        if (step2.timeConfidence === 'inferred_high' && step2.tSwitch != null) {
          timeLine = t('accounts.detectRecTimeInferred', { time: fmtResetClock(step2.tSwitch) });
        } else if (step2.timeConfidence === 'exact' && step2.tSwitch != null) {
          timeLine = t('accounts.detectRecTimeFast', { time: fmtResetClock(step2.tSwitch) });
        } else if (step2.timeConfidence === 'ambiguous') {
          timeLine = t('accounts.detectRecTimeAmbiguous');
        }
        const cands = Array.isArray(step2.candidates) ? step2.candidates : [];
        if (cands.length > 0 && det.level !== 'A' && det.step1?.kind !== 'same_account') {
          candHtml = `<div class="acc-detect-cands">${cands
            .map(
              (c) =>
                `<button type="button" class="btn-xs" data-action="apply-detect-time" data-ts="${esc(c.ts)}">${esc(formatDetectCandidateLabel(c))}</button>`
            )
            .join('')}</div>`;
        }
      }
      const idLine = snap?.email
        ? `<div class="acc-detect-id mono">${esc(snap.email)}${snap.plan_tier ? ` · ${esc(snap.plan_tier)}` : ''}</div>`
        : '';
      detectBoxHtml = `
        <div class="acc-detect-box">
          <div class="acc-detect-head">
            <strong>${esc(t('accounts.detectRecTitle'))}</strong>
            ${det.level === 'A' ? `<span class="pill xs ok">${esc(t('accounts.detectRecAutoApplied'))}</span>` : ''}
          </div>
          ${idLine}
          ${reasonStr ? `<div class="acc-detect-reason">${esc(reasonStr)}</div>` : ''}
          ${timeLine ? `<div class="muted-note num" style="font-size:10.5px">${esc(timeLine)}</div>` : ''}
          ${candHtml}
          ${!detRes.probeOk && detRes.probeCode === 'unsupported_platform' ? `<div class="muted-note" style="font-size:10px">${esc(t('accounts.detectRecProbeUnavailable'))}</div>` : ''}
        </div>
      `;
    }

    const editingHintHtml = f.editingSwitchId
      ? `<div class="acc-preview-box num">${esc(t('accounts.editingNoticeTimeHint', { time: f.customAt ? f.customAt.replace('T', ' ') : '—' }))}</div>`
      : '';

    const previewHtml = f.preview
      ? `<div class="acc-preview-box num">${
          f.preview.affectedTurns > 0
            ? esc(
                t('accounts.previewSummary', {
                  turns: f.preview.affectedTurns,
                  convs: f.preview.affectedConversations
                })
              )
            : esc(t('accounts.previewZero'))
        }</div>`
      : '';

    pop.innerHTML = `
      <div class="upd-pop-head">
        <span class="upd-pop-title">${esc(t('accounts.popTitle'))}</span>
        <button type="button" class="icon-btn" data-action="close-acc-switch-pop" aria-label="${esc(t('common.cancel'))}">
          <svg class="icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
        </button>
      </div>
      <div class="acc-pop-status">
        <div class="acc-pop-status-row">
          <span>CLI</span>
          <span class="acc-pop-status-val">
            <span class="acc-dot" style="background:${safeColor(cliAcc?.color)}"></span>
            <span class="truncate">${esc(cliAcc?.name || 'Default')}</span>
            ${cliSw ? `<span class="muted-note num" style="font-weight:400">${esc(t('accounts.activeFrom', { time: fmtTimeShort(cliSw.effectiveFromMs) }))}</span>` : ''}
          </span>
        </div>
        <div class="acc-pop-status-row">
          <span>Desktop</span>
          <span class="acc-pop-status-val">
            <span class="acc-dot" style="background:${safeColor(deskAcc?.color)}"></span>
            <span class="truncate">${esc(deskAcc?.name || 'Default')}</span>
            ${deskSw ? `<span class="muted-note num" style="font-weight:400">${esc(t('accounts.activeFrom', { time: fmtTimeShort(deskSw.effectiveFromMs) }))}</span>` : ''}
          </span>
        </div>
      </div>
      <button type="button" class="btn-sm acc-detect-btn" data-action="detect-acc-switch" ${f.detecting || f.submitting ? 'disabled' : ''}>
        ${esc(f.detecting ? t('accounts.detectingBtn') : t('accounts.detectRecommendBtn'))}
      </button>
      ${detectBoxHtml}
      ${editingHintHtml}
      <form id="acc-switch-form" style="display:flex;flex-direction:column;gap:7px">
        <div class="field">
          <label>${esc(t('accounts.targetAccount'))} · ${esc(t(`accounts.targetMode.${mode}`))}</label>
          <div class="acc-switch-targets" role="radiogroup" aria-label="${esc(t('accounts.targetAccount'))}">
            ${activeAccounts
              .map((a) => {
                const entry = byAccount?.find((item) => item?.account?.id === a.id);
                const summaries = entry?.summaries ?? (state.quotaData?.accountId === a.id ? state.quotaData.summaries : null);
                return renderAccountSwitchTarget(a, summaries || [], mode, {
                  detected: a.id === detTargetId,
                  recommended: a.id === recInfo.bestGeminiId || a.id === recInfo.best3pId,
                });
              })
              .join('')}
          </div>
        </div>
        <div class="field">
          <label>${esc(t('accounts.scopeLabel'))}</label>
          <div class="seg" style="width:100%">
            <button type="button" class="${f.source === 'all' ? 'active' : ''}" data-action="set-acc-sw-scope" data-scope="all">${esc(t('accounts.scopeAll'))}</button>
            <button type="button" class="${f.source === 'cli' ? 'active' : ''}" data-action="set-acc-sw-scope" data-scope="cli">${esc(t('accounts.scopeCli'))}</button>
            <button type="button" class="${f.source === 'desktop' ? 'active' : ''}" data-action="set-acc-sw-scope" data-scope="desktop">${esc(t('accounts.scopeDesktop'))}</button>
          </div>
        </div>
        <div class="field">
          <label>${esc(t('accounts.timeLabel'))}</label>
          <div class="quick-chips">
            <button type="button" class="quick-chip ${f.timeMode === 'now' ? 'active' : ''}" data-action="set-acc-sw-time" data-mode="now">${esc(t('accounts.timeNow'))}</button>
            <button type="button" class="quick-chip ${f.timeMode === 'custom' ? 'active' : ''}" data-action="set-acc-sw-time" data-mode="custom">${esc(t('accounts.timeCustom'))}</button>
          </div>
          ${
            f.timeMode === 'custom'
              ? `<input id="acc-sw-custom-time" type="datetime-local" value="${esc(f.customAt)}" style="margin-top:4px">`
              : ''
          }
        </div>
        <div class="field">
          <label for="acc-sw-note">${esc(t('accounts.noteLabel'))}</label>
          <input id="acc-sw-note" type="text" placeholder="${esc(t('accounts.notePlaceholder'))}" value="${esc(f.note)}">
        </div>
        ${previewHtml}
        ${f.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(f.error)}</div>` : ''}
        <div class="upd-pop-actions" style="justify-content:space-between">
          <button type="button" class="btn-sm" data-action="preview-acc-switch" ${f.previewing || f.submitting ? 'disabled' : ''}>${esc(f.previewing ? t('accounts.previewing') : t('accounts.previewBtn'))}</button>
          <button type="submit" class="btn-sm primary" ${f.submitting ? 'disabled' : ''}>${esc(f.submitting ? t('accounts.saving') : t('accounts.saveSwitchBtn'))}</button>
        </div>
      </form>
    `;

    pop.classList.remove('hidden');
    if (dom.btnAccountSwitch) dom.btnAccountSwitch.setAttribute('aria-expanded', 'true');
    positionAccountSwitchPopover();
    if (scrollTop) pop.querySelector('.acc-switch-targets').scrollTop = scrollTop;
    pop.querySelector('.acc-switch-target.active')?.scrollIntoView?.({ block: 'nearest' });
  }

  function renderSwitchNoticeBanner() {
    const el = dom.switchNoticeBanner;
    if (!el) return;
    const notice = state.switchProposals?.notice || null;
    const switches = state.accountsState?.switches;
    const swExists =
      notice &&
      (!Array.isArray(switches) || switches.some((sw) => sw.id === notice.switchId));
    if (!notice || !swExists || state.dismissedNoticeIds.has(notice.switchId)) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }

    const swRow = Array.isArray(switches) ? switches.find((s) => s.id === notice.switchId) : null;
    const accName = getAccountDisplayName(notice.toAccountId) || notice.toAccountName || notice.toAccountId;
    const acc = getAccountById(notice.toAccountId);
    const reasonText =
      notice.basis === 'fingerprint_high' || notice.origin === 'auto_fingerprint'
        ? t('switchProposal.noticeReasonFingerprint')
        : notice.method === 'login_wizard'
          ? notice.email
            ? `${t('switchProposal.noticeReasonWizard')} · ${notice.email}`
            : t('switchProposal.noticeReasonWizard')
          : notice.method === 'watcher_event'
            ? notice.email
              ? `${t('switchProposal.noticeReasonWatcher')} · ${notice.email}`
              : t('switchProposal.noticeReasonWatcher')
            : notice.method === 'first_turn_inference'
            ? t('switchProposal.noticeReasonInference')
            : notice.email
              ? `${t('switchProposal.noticeReasonEmail')} · ${notice.email}`
              : t('switchProposal.noticeReasonEmail');
    const timeText = fmtResetClock(notice.effectiveFromMs);
    const showSyncDesktop = Boolean(notice.offerDesktopSync && (!swRow || swRow.source === 'cli'));
    const ro = isReadOnlyMode();

    el.innerHTML = `
      <div class="switch-banner-main">
        <span class="acc-dot" style="background:${safeColor(acc?.color)}"></span>
        <span class="switch-banner-text">${esc(t('switchProposal.noticeText', { acc: accName, time: timeText, reason: reasonText }))}</span>
      </div>
      <div class="switch-banner-actions">
        ${
          !ro
            ? `<button type="button" class="btn-xs" data-action="notice-edit-time" ${state.noticeBusy ? 'disabled' : ''}>${esc(t('switchProposal.noticeEditTime'))}</button>
               <button type="button" class="btn-xs" data-action="notice-undo" ${state.noticeBusy ? 'disabled' : ''}>${esc(t('switchProposal.noticeUndo'))}</button>
               ${showSyncDesktop ? `<button type="button" class="btn-xs primary" data-action="notice-sync-desktop" ${state.noticeBusy ? 'disabled' : ''}>${esc(t('switchProposal.noticeSyncDesktop'))}</button>` : ''}`
            : ''
        }
        <button type="button" class="icon-btn" data-action="notice-dismiss" aria-label="${esc(t('common.cancel'))}">×</button>
      </div>
    `;
    el.classList.remove('hidden');
  }

  function renderSwitchProposalBanner() {
    const el = dom.switchProposalBanner;
    if (!el) return;
    const prop = state.switchProposals?.proposal || null;
    if (!prop) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }

    const ro = isReadOnlyMode();
    const isNewEmail = prop.kind === 'new_email' && prop.email;
    let titleText = '';
    if (isNewEmail) {
      titleText = t('switchProposal.bannerTitleNewEmail', { email: prop.email });
    } else if (prop.suggestedAccountId) {
      const targetName = getAccountDisplayName(prop.suggestedAccountId) || prop.suggestedAccountName || prop.suggestedAccountId;
      titleText = t('switchProposal.bannerTitleB', { acc: targetName });
    } else {
      titleText = t('switchProposal.bannerTitleUnknown');
    }

    const confLbl =
      prop.confidence === 'high'
        ? t('accounts.confHigh')
        : prop.confidence === 'medium'
          ? t('accounts.confMedium')
          : t('accounts.confExact');

    const propIdAttr = prop.id ? ` data-proposal-id="${esc(prop.id)}"` : '';
    const propObsAttr = prop.observedAt != null ? ` data-proposal-observed-at="${esc(prop.observedAt)}"` : '';
    const propRevAttr = ` data-proposal-revision="${esc(prop.revision ?? 1)}"`;
    const actionsHtml = ro
      ? ''
      : isNewEmail
        ? prop.suggestedAccountId
          ? `<button type="button" class="btn-xs primary" data-action="open-proposal-modal" data-mode="bind"${propIdAttr}>${esc(t('switchProposal.bannerBindExistingBtn'))} (${esc(getAccountDisplayName(prop.suggestedAccountId) || prop.suggestedAccountName || prop.suggestedAccountId)})</button>
             <button type="button" class="btn-xs" data-action="open-proposal-modal" data-mode="create"${propIdAttr}>${esc(t('switchProposal.bannerCreateBindBtn', { email: prop.email }))}</button>
             <button type="button" class="btn-xs" data-action="dismiss-proposal"${propIdAttr}>${esc(t('switchProposal.bannerDismissBtn'))}</button>`
          : `<button type="button" class="btn-xs primary" data-action="open-proposal-modal" data-mode="create"${propIdAttr}>${esc(t('switchProposal.bannerCreateBindBtn', { email: prop.email }))}</button>
             <button type="button" class="btn-xs" data-action="open-proposal-modal" data-mode="bind"${propIdAttr}>${esc(t('switchProposal.bannerBindExistingBtn'))}</button>
             <button type="button" class="btn-xs" data-action="dismiss-proposal"${propIdAttr}>${esc(t('switchProposal.bannerDismissBtn'))}</button>`
        : `<button type="button" class="btn-xs primary" data-action="open-proposal-modal" data-mode="pick"${propIdAttr}>${esc(t('switchProposal.bannerReviewBtn'))}</button>
           ${prop.suggestedAccountId ? `<button type="button" class="btn-xs" data-action="confirm-proposal-quick"${propIdAttr}${propObsAttr}${propRevAttr}>${esc(t('switchProposal.bannerConfirmQuickBtn'))}</button>` : ''}
           <button type="button" class="btn-xs" data-action="dismiss-proposal"${propIdAttr}>${esc(t('switchProposal.bannerDismissBtn'))}</button>`;

    el.innerHTML = `
      <div class="switch-banner-main">
        <span class="switch-banner-badges">
          <span class="pill xs warn">${esc(t('switchProposal.badgeConfirm'))}</span>
          <span class="pill xs outline">${esc(confLbl)}</span>
          ${prop.planTier ? `<span class="pill xs accent">${esc(prop.planTier)}</span>` : ''}
        </span>
        <span class="switch-banner-text">${esc(titleText)}</span>
      </div>
      <div class="switch-banner-actions">${actionsHtml}</div>
    `;
    el.classList.remove('hidden');
  }

  function buildPreviewMockProposals() {
    const now = Date.now();
    const accs = getActiveAccountsList();
    const targetAcc = accs[1] || accs[0] || { id: 'default', name: 'Work Pro' };
    return {
      notice: {
        switchId: 99001,
        fromAccountId: accs[0]?.id || 'default',
        toAccountId: targetAcc.id,
        toAccountName: targetAcc.name,
        email: 'work.pro@gmail.com',
        effectiveFromMs: now - 14 * 60_000,
        timeConfidence: 'inferred_high',
        method: 'first_turn_inference',
        offerDesktopSync: true,
        createdAt: now,
      },
      bProposal: {
        id: 'preview_b',
        level: 'B',
        kind: 'email_match',
        origin: 'auto_email',
        confidence: 'exact',
        fromAccountId: accs[0]?.id || 'default',
        suggestedAccountId: targetAcc.id,
        suggestedAccountName: targetAcc.name,
        email: 'work.pro@gmail.com',
        planTier: 'Google AI Pro',
        suggestedTier: 'pro',
        downgradedOver30m: true,
        candidates: [
          { kind: 'first_turn', ts: now - 48 * 60_000, hasTurns: true, label: 'first_turn_in_window' },
          { kind: 'detect_time', ts: now, label: 'detect_time' },
        ],
        observedFingerprint: { 'gemini|7d': now + 5 * 86400_000, '3p|7d': now + 4 * 86400_000 },
        observedBuckets: [
          { pool: 'gemini', windowType: '7d', remainingPct: 84, resetAt: now + 5 * 86400_000 },
          { pool: '3p', windowType: '7d', remainingPct: 62, resetAt: now + 4 * 86400_000 },
        ],
      },
      cNewEmail: {
        id: 'preview_c_email',
        level: 'C',
        kind: 'new_email',
        origin: 'auto_email',
        confidence: 'exact',
        fromAccountId: accs[0]?.id || 'default',
        suggestedAccountId: null,
        suggestedAccountName: null,
        email: 'ultra.team@gmail.com',
        planTier: 'Google AI Ultra (5x)',
        suggestedTier: 'ultra_5x',
        candidates: [
          { kind: 'first_turn', ts: now - 18 * 60_000, hasTurns: true, label: 'first_turn_in_window' },
          { kind: 'detect_time', ts: now, label: 'detect_time' },
        ],
        observedFingerprint: { 'gemini|7d': now + 6 * 86400_000 },
        observedBuckets: [{ pool: 'gemini', windowType: '7d', remainingPct: 96, resetAt: now + 6 * 86400_000 }],
      },
      cAnomaly: {
        id: 'preview_c_anom',
        level: 'C',
        kind: 'anomaly_unknown',
        origin: 'auto_fingerprint',
        confidence: 'medium',
        fromAccountId: accs[0]?.id || 'default',
        suggestedAccountId: null,
        suggestedAccountName: null,
        email: '',
        planTier: '',
        suggestedTier: 'unknown',
        candidates: [
          { kind: 'first_turn', ts: now - 25 * 60_000, hasTurns: true, label: 'first_turn_in_window' },
          { kind: 'detect_time', ts: now, label: 'detect_time' },
        ],
        observedFingerprint: { 'gemini|7d': now + 3 * 86400_000, '3p|7d': now + 2 * 86400_000 },
        observedBuckets: [
          { pool: 'gemini', windowType: '7d', remainingPct: 41, resetAt: now + 3 * 86400_000 },
          { pool: '3p', windowType: '7d', remainingPct: 18, resetAt: now + 2 * 86400_000 },
        ],
      },
    };
  }

  function renderSwitchBanners() {
    if (state.query.previewBanners) {
      const mocks = buildPreviewMockProposals();
      state.switchProposals = {
        ...(state.switchProposals || {}),
        notice: mocks.notice,
        proposal: state.previewSelectedProposal || mocks.cNewEmail,
      };
      renderSwitchNoticeBanner();
      const el = dom.switchProposalBanner;
      if (el) {
        const renderPreviewRow = (prop, key) => {
          const isNewEmail = prop.kind === 'new_email' && prop.email;
          const titleText = isNewEmail
            ? t('switchProposal.bannerTitleNewEmail', { email: prop.email })
            : prop.suggestedAccountId
              ? t('switchProposal.bannerTitleB', { acc: prop.suggestedAccountName || prop.suggestedAccountId })
              : t('switchProposal.bannerTitleUnknown');
          const confLbl =
            prop.confidence === 'high' ? t('accounts.confHigh') : prop.confidence === 'medium' ? t('accounts.confMedium') : t('accounts.confExact');
          const actionsHtml = isNewEmail
            ? `<button type="button" class="btn-xs primary" data-action="preview-open-prop" data-preview-key="${key}" data-mode="create">${esc(t('switchProposal.bannerCreateBindBtn', { email: prop.email }))}</button>
               <button type="button" class="btn-xs" data-action="preview-open-prop" data-preview-key="${key}" data-mode="bind">${esc(t('switchProposal.bannerBindExistingBtn'))}</button>`
            : `<button type="button" class="btn-xs primary" data-action="preview-open-prop" data-preview-key="${key}" data-mode="pick">${esc(t('switchProposal.bannerReviewBtn'))}</button>`;
          return `
            <div class="preview-banner-item">
              <div class="switch-banner-main">
                <span class="pill xs warn">${esc(prop.level)}</span>
                <span class="pill xs outline">${esc(confLbl)}</span>
                <span class="switch-banner-text">${esc(titleText)}</span>
                ${prop.planTier ? `<span class="pill xs accent">${esc(prop.planTier)}</span>` : ''}
              </div>
              <div class="switch-banner-actions">${actionsHtml}</div>
            </div>
          `;
        };
        el.innerHTML = `
          <div class="preview-banners-stack">
            ${renderPreviewRow(mocks.bProposal, 'bProposal')}
            ${renderPreviewRow(mocks.cNewEmail, 'cNewEmail')}
            ${renderPreviewRow(mocks.cAnomaly, 'cAnomaly')}
          </div>
        `;
        el.classList.remove('hidden');
      }
      return;
    }
    renderSwitchNoticeBanner();
    renderSwitchProposalBanner();
  }

  function suggestNameFromEmail(email) {
    const localRaw = String(email || '').split('@')[0] || '';
    const withoutPlus = localRaw.split('+')[0] || localRaw;
    const clean = withoutPlus.replace(/[^a-zA-Z0-9._-]+/g, ' ').trim();
    if (!clean) return 'CLI Account';
    return clean.charAt(0).toUpperCase() + clean.slice(1).slice(0, 32);
  }

  function resolveDefaultProposalScope() {
    if (state.accountsState?.settings?.syncDesktopAndCliTimeline === false) return 'cli';
    const cliId = state.accountsState?.activeBySource?.cli || 'default';
    const desktopId = state.accountsState?.activeBySource?.desktop || 'default';
    return cliId === desktopId ? 'all' : 'cli';
  }

  function resolveProposalBindAccountId(prop, activeAccounts) {
    const emailNorm = String(prop?.email || '').trim().toLowerCase();
    const isBindable = (a) => {
      if (!a) return false;
      if (!emailNorm) return true;
      const cur = String(a.externalEmail || '').trim().toLowerCase();
      return !cur || cur === emailNorm;
    };
    const byId = (id) => activeAccounts.find((a) => a.id === id) || null;
    if (prop?.suggestedAccountId) {
      const rec = byId(prop.suggestedAccountId);
      if (isBindable(rec)) return rec.id;
    }
    if (prop?.kind === 'new_email' && prop?.fromAccountId) {
      const cur = byId(prop.fromAccountId);
      if (isBindable(cur)) return cur.id;
    }
    const firstBindable = activeAccounts.find((a) => isBindable(a));
    if (firstBindable) return firstBindable.id;
    return '';
  }

  function openProposalModal(requestedMode = '') {
    const prop = state.switchProposals?.proposal || null;
    if (!prop) return;
    const pm = state.proposalModal;
    const activeAccounts = getActiveAccountsList();
    const isNewEmail = prop.kind === 'new_email';
    pm.proposalId = prop.id || '';
    pm.proposalSnapshot = structuredClone(prop);
    pm.staleProposal = false;
    pm.mode =
      requestedMode === 'create' || requestedMode === 'bind' || requestedMode === 'pick'
        ? requestedMode
        : isNewEmail
          ? prop.suggestedAccountId
            ? 'bind'
            : 'create'
          : 'pick';
    pm.accountId =
      pm.mode === 'bind' || isNewEmail
        ? resolveProposalBindAccountId(prop, activeAccounts)
        : prop.suggestedAccountId && activeAccounts.some((a) => a.id === prop.suggestedAccountId)
          ? prop.suggestedAccountId
          : (activeAccounts.find((a) => a.id !== prop.fromAccountId) || activeAccounts[0])?.id || 'default';
    pm.source = resolveDefaultProposalScope();
    pm.candKey = '0';
    pm.customAt = toDatetimeLocalValue(prop.candidates?.[0]?.ts || Date.now());
    pm.createEmail = prop.email || '';
    pm.createTier = prop.suggestedTier && prop.suggestedTier !== 'unknown' ? prop.suggestedTier : mapPlanTierClient(prop.planTier);
    pm.createName = suggestNameFromEmail(prop.email);
    pm.createColor = pickUnusedAccountColor();
    pm.busy = false;
    pm.error = '';
    pm.open = true;
    renderSwitchProposalModal();
    if (dom.switchProposalModal) dom.switchProposalModal.focus({ preventScroll: true });
  }

  function closeProposalModal() {
    state.proposalModal.open = false;
    state.proposalModal.error = '';
    state.proposalModal.proposalId = '';
    state.proposalModal.proposalSnapshot = null;
    state.proposalModal.staleProposal = false;
    closeCustomDropdown();
    if (dom.switchProposalBackdrop) dom.switchProposalBackdrop.classList.add('hidden');
    if (dom.switchProposalModal) dom.switchProposalModal.classList.add('hidden');
  }

  // =========================================================================
  // 16b. Official CLI Login Wizard & Incremental Onboarding Top Banner / Modal
  // =========================================================================
  function stopCliWizardPoll() {
    if (state.cliWizard.pollTimer) {
      clearInterval(state.cliWizard.pollTimer);
      state.cliWizard.pollTimer = null;
    }
  }

  function setSettingsSectionCollapsed(fullKey, collapsed) {
    const key = String(fullKey || '').trim();
    if (!key) return;
    const nextVal = Boolean(collapsed);
    state.uiState.collapsedSections = {
      ...(state.uiState.collapsedSections || {}),
      [key]: nextVal
    };
    try {
      const raw = window.localStorage?.getItem('agy-lens-settings-collapsed-v1');
      const parsed = raw ? JSON.parse(raw) : {};
      const nextLocal = parsed && typeof parsed === 'object' ? { ...parsed, [key]: nextVal } : { [key]: nextVal };
      window.localStorage?.setItem('agy-lens-settings-collapsed-v1', JSON.stringify(nextLocal));
    } catch {
      // ignore storage errors
    }
    if (!isReadOnlyMode()) {
      schedulePersistUiState({ collapsedSections: { [key]: nextVal } });
    }
  }

  function toggleSettingsSection(secKey) {
    const fullKey = `settings:${secKey}`;
    const curCollapsed = Boolean(state.uiState?.collapsedSections?.[fullKey]);
    if (!curCollapsed && secKey === 'accounts') delete state.quotaDetails.switches;
    if (!curCollapsed && secKey === 'auto-quota') delete state.quotaDetails.resets;
    setSettingsSectionCollapsed(fullKey, !curCollapsed);
    renderSettings();
  }

  function ensureCliWizardPoll() {
    const st = state.cliWizard.data?.state || 'idle';
    const active = ['checking', 'confirm_switch', 'awaiting_url', 'awaiting_code', 'submitting_code', 'verifying'].includes(st);
    const fast = ['checking', 'awaiting_url', 'submitting_code', 'verifying'].includes(st);
    if (active) {
      const wantMs = fast ? 800 : 2000;
      if (!state.cliWizard.pollTimer || state.cliWizard.pollMs !== wantMs) {
        stopCliWizardPoll();
        state.cliWizard.pollMs = wantMs;
        state.cliWizard.pollTimer = setInterval(() => {
          void fetchCliWizardStatus({ fromPoll: true });
        }, wantMs);
      }
    } else {
      stopCliWizardPoll();
    }
  }

  async function fetchCliWizardStatus({ fromPoll = false } = {}) {
    try {
      const prevState = state.cliWizard.data?.state || 'idle';
      const res = await getJson('/api/cli-login/status');
      state.cliWizard.data = res;
      ensureCliWizardPoll();
      const nextState = res?.state || 'idle';
      if (fromPoll && prevState !== 'done' && nextState === 'done') {
        await Promise.all([
          fetchAutoQuotaStatus({ forceProbe: true }),
          refreshAccountsState(),
          fetchSwitchProposals({ silent: true }),
          fetchAccountSwitcherStatus()
        ]);
      }
      if (!fromPoll || prevState !== nextState) {
        renderSettingsIfNotEditing();
      }
      return res;
    } catch {
      const curSt = state.cliWizard.data?.state || 'idle';
      const stillActive = ['checking', 'confirm_switch', 'awaiting_url', 'awaiting_code', 'submitting_code', 'verifying'].includes(curSt);
      if (!fromPoll || !stillActive) {
        stopCliWizardPoll();
      }
      return null;
    }
  }

  async function startCliWizard(mode = 'auto') {
    if (isReadOnlyMode()) return;
    const wiz = state.cliWizard;
    wiz.busy = true;
    wiz.msg = '';
    wiz.msgTone = '';
    renderSettings();
    try {
      const res = await postJson('/api/cli-login/start', { mode });
      if (res?.status) wiz.data = res.status;
      if (!res?.ok && res?.error) {
        wiz.msg = res.error;
        wiz.msgTone = 'bad';
      }
      ensureCliWizardPoll();
    } catch (err) {
      wiz.msg = err.message || t('common.readFailed');
      wiz.msgTone = 'bad';
    } finally {
      wiz.busy = false;
      renderSettings();
    }
  }

  async function confirmCliWizardSwitch() {
    if (isReadOnlyMode()) return;
    const wiz = state.cliWizard;
    const sessionId = wiz.data?.sessionId || '';
    if (!sessionId) return;
    wiz.busy = true;
    wiz.msg = '';
    wiz.msgTone = '';
    renderSettings();
    try {
      const res = await postJson('/api/cli-login/confirm-switch', { sessionId });
      if (res?.status) wiz.data = res.status;
      if (!res?.ok && res?.error) {
        wiz.msg = res.error;
        wiz.msgTone = 'bad';
      }
      ensureCliWizardPoll();
    } catch (err) {
      wiz.msg = err.message || t('common.readFailed');
      wiz.msgTone = 'bad';
    } finally {
      wiz.busy = false;
      renderSettings();
    }
  }

  async function submitCliWizardCode(rawCode) {
    if (isReadOnlyMode()) return;
    const wiz = state.cliWizard;
    const sessionId = wiz.data?.sessionId || '';
    if (!sessionId || !rawCode) return;
    wiz.busy = true;
    wiz.msg = '';
    wiz.msgTone = '';
    renderSettings();
    try {
      const res = await postJson('/api/cli-login/submit-code', { sessionId, code: rawCode });
      if (res?.status) wiz.data = res.status;
      if (!res?.ok && res?.error) {
        wiz.msg = res.error;
        wiz.msgTone = 'bad';
      }
      ensureCliWizardPoll();
    } catch (err) {
      wiz.msg = err.message || t('common.readFailed');
      wiz.msgTone = 'bad';
    } finally {
      wiz.busy = false;
      renderSettings();
    }
  }

  async function cancelCliWizard() {
    if (isReadOnlyMode()) return;
    const wiz = state.cliWizard;
    wiz.busy = true;
    wiz.msg = '';
    renderSettings();
    try {
      const res = await postJson('/api/cli-login/cancel', { sessionId: wiz.data?.sessionId || '' });
      if (res?.status) wiz.data = res.status;
      stopCliWizardPoll();
    } catch (err) {
      wiz.msg = err.message || t('common.readFailed');
      wiz.msgTone = 'bad';
    } finally {
      wiz.busy = false;
      renderSettings();
    }
  }

  async function fetchAccountSwitcherStatus() {
    const sw = state.accountSwitcher;
    try {
      const res = await getJson('/api/account-switcher/status');
      sw.data = res;
      if (!sw.scope && res?.platform) {
        sw.scope = res.platform === 'linux' ? 'cli+hub' : 'desktop';
      }
      state.onboarding.switcherStatusReady = true;
      renderSettingsIfNotEditing();
      if (state.booted) renderOnboardingBanner();
      return res;
    } catch {
      state.onboarding.switcherStatusReady = true;
      return null;
    }
  }

  async function captureAccountSwitcherSlot({ fromWizard = false } = {}) {
    if (isReadOnlyMode()) return;
    const sw = state.accountSwitcher;
    sw.busy = true;
    sw.msg = '';
    sw.msgTone = '';
    renderSettings();
    try {
      let label = '';
      const candidateEmail = (
        fromWizard
          ? String(state.cliWizard.data?.result?.email || '')
          : String(sw.data?.activeSlotSummary?.email || '')
      ).trim().toLowerCase();
      if (candidateEmail) {
        const matched = (state.accountsState?.accounts || []).find(
          (a) => String(a.externalEmail || '').trim().toLowerCase() === candidateEmail
        );
        const candidate = matched?.name || '';
        if (candidate && /^[\p{L}\p{N} _.-]{1,48}$/u.test(candidate)) label = candidate;
      }
      const res = await postJson('/api/account-switcher/capture', label ? { label } : {});
      if (res?.status) sw.data = res.status;
      if (res?.ok) {
        sw.msg = t('accounts.switcherCaptureOk');
        sw.msgTone = 'ok';
      } else {
        sw.msg = res?.error || res?.errorCode || t('common.readFailed');
        sw.msgTone = 'bad';
      }
    } catch (err) {
      sw.msg = err.message || t('common.readFailed');
      sw.msgTone = 'bad';
    } finally {
      sw.busy = false;
      renderSettings();
    }
  }

  async function switchAccountSwitcherSlot(slotId) {
    if (isReadOnlyMode() || !slotId) return;
    const sw = state.accountSwitcher;
    const platform = sw.data?.platform || 'linux';
    const scope = sw.scope || (platform === 'linux' ? 'cli+hub' : 'desktop');
    const hot = platform === 'linux' ? scope === 'cli+hub' && !sw.linuxRestartServer : true;
    const noRestart = false;
    sw.busy = true;
    sw.msg = '';
    sw.msgTone = '';
    renderSettings();
    try {
      const res = await postJson('/api/account-switcher/switch', { slotId, scope, noRestart, hot });
      if (res?.status) sw.data = res.status;
      const procs = Array.isArray(res?.processes) && res.processes.length > 0
        ? res.processes
        : Array.isArray(res?.receipt?.staleProcesses) && res.receipt.staleProcesses.length > 0
          ? res.receipt.staleProcesses
          : [];
      const errCode = res?.errorCode || res?.receipt?.errorCode || '';
      if (res?.ok && (res.mode === 'detached' || res.mode === 'async' || res.accepted)) {
        sw.msg = t('accounts.switcherSwitchAsyncOk');
        sw.msgTone = 'warn';
        if (sw.pollTimer) {
          clearInterval(sw.pollTimer);
          sw.pollTimer = null;
        }
        let polls = 0;
        sw.pollTimer = setInterval(async () => {
          polls += 1;
          const st = await fetchAccountSwitcherStatus();
          if (polls >= 8 || (st && !st.hasLock && !st.hasJournal && st.pendingReceiptsCount === 0)) {
            if (sw.pollTimer) {
              clearInterval(sw.pollTimer);
              sw.pollTimer = null;
            }
            if (st?.lastNotice?.status === 'failed') {
              sw.msg = st.lastNotice.errorCode || t('common.readFailed');
              sw.msgTone = 'bad';
              renderSettingsIfNotEditing();
            } else if (st?.lastNotice?.status === 'stale_ls') {
              sw.msg = t('accounts.switcherStaleLsWarn');
              sw.msgTone = 'warn';
              await refreshAccountsState();
              renderSettingsIfNotEditing();
            } else if (st?.lastNotice?.status === 'committed') {
              sw.msg = t('accounts.switcherSwitchSyncOk');
              sw.msgTone = 'ok';
              await refreshAccountsState();
              renderSettingsIfNotEditing();
            }
          }
        }, 3000);
      } else if (res?.ok) {
        sw.msg = res.receipt?.status === 'stale_ls' ? t('accounts.switcherStaleLsWarn') : t('accounts.switcherSwitchSyncOk');
        sw.msgTone = res.receipt?.status === 'stale_ls' ? 'warn' : 'ok';
        await Promise.all([
          refreshAccountsState(),
          fetchAutoQuotaStatus({ forceProbe: false }),
          fetchSwitchProposals({ silent: true }),
        ]);
      } else if (procs.length > 0) {
        const procText = procs.map((p) => `${p.name}(${p.pid})`).join(', ');
        sw.msg = t('accounts.switcherBusyProcsErr', { procs: procText });
        sw.msgTone = 'bad';
      } else {
        sw.msg = res?.error || errCode || t('common.readFailed');
        sw.msgTone = 'bad';
      }
    } catch (err) {
      sw.msg = err.message || t('common.readFailed');
      sw.msgTone = 'bad';
    } finally {
      sw.busy = false;
      renderSettings();
    }
  }

  async function executeRemoveAccountSwitcherSlot(slotId) {
    if (isReadOnlyMode() || !slotId) return;
    const sw = state.accountSwitcher;
    sw.installBusy = true;
    sw.installError = '';
    renderSwitcherInstallModal();
    try {
      const res = await postJson('/api/account-switcher/remove', { slotId });
      if (res?.status) sw.data = res.status;
      if (res?.ok) {
        sw.installBusy = false;
        sw.installModalOpen = false;
        renderSwitcherInstallModal();
        renderSettings();
        return;
      }
      sw.installError = res?.error || res?.errorCode || t('common.readFailed');
    } catch (err) {
      sw.installError = err.message || t('common.readFailed');
    } finally {
      sw.installBusy = false;
      renderSwitcherInstallModal();
      renderSettings();
    }
  }

  async function recoverAccountSwitcher() {
    if (isReadOnlyMode()) return;
    const sw = state.accountSwitcher;
    sw.busy = true;
    sw.msg = '';
    sw.msgTone = '';
    renderSettings();
    try {
      const res = await postJson('/api/account-switcher/recover', {});
      if (res?.status) sw.data = res.status;
      sw.msg = res?.ok ? t('accounts.switcherRecoverOk') : res?.error || res?.errorCode || t('common.readFailed');
      sw.msgTone = res?.ok ? 'ok' : 'bad';
      await refreshAccountsState();
    } catch (err) {
      sw.msg = err.message || t('common.readFailed');
      sw.msgTone = 'bad';
    } finally {
      sw.busy = false;
      renderSettings();
    }
  }

  function renderSwitcherInstallModal() {
    const modal = dom.switcherInstallModal;
    const backdrop = dom.switcherInstallBackdrop;
    if (!modal || !backdrop) return;
    const sw = state.accountSwitcher;
    if (!sw.installModalOpen) {
      backdrop.classList.add('hidden');
      modal.classList.add('hidden');
      return;
    }
    const busy = Boolean(sw.installBusy);
    const mode = sw.modalMode || 'install';
    let modalTitle = t('accounts.switcherInstallModalTitle');
    let bodyHtml = '';
    let confirmCls = 'btn-sm primary';
    let confirmLbl = busy ? t('accounts.switcherInstallModalInstalling') : t('accounts.switcherInstallModalConfirm');
    if (mode === 'uninstall') {
      modalTitle = t('accounts.switcherUninstallModalTitle');
      bodyHtml = `<div class="sw-modal-lead">${esc(t('accounts.switcherUninstallConfirm'))}</div>`;
      confirmCls = 'btn-sm danger';
      confirmLbl = busy ? t('accounts.switcherUninstallBusyBtn') : t('accounts.switcherUninstallConfirmBtn');
    } else if (mode === 'remove') {
      modalTitle = t('accounts.switcherRemoveModalTitle');
      const targetLine = sw.modalSlotName ? `<div class="sw-modal-note mono">${esc(sw.modalSlotName)}</div>` : '';
      bodyHtml = `<div class="sw-modal-lead">${esc(t('accounts.switcherRemoveConfirm'))}</div>${targetLine}`;
      confirmCls = 'btn-sm danger';
      confirmLbl = busy ? t('accounts.switcherRemoveBusyBtn') : t('accounts.switcherRemoveConfirmBtn');
    } else {
      bodyHtml = `
        <div class="sw-modal-lead">${esc(t('accounts.switcherInstallModalLead'))}</div>
        <ul class="sw-modal-list">
          <li>${esc(t('accounts.switcherInstallModalP1'))}</li>
          <li>${esc(t('accounts.switcherInstallModalP2'))}</li>
          <li>${esc(t('accounts.switcherInstallModalP3'))}</li>
          <li>${esc(t('accounts.switcherInstallModalP4'))}</li>
        </ul>
        <div class="sw-modal-note">${esc(t('accounts.switcherInstallModalDisclaimer'))}</div>
      `;
    }
    modal.innerHTML = `
      <div class="modal-head">
        <div class="modal-title-wrap">
          <h3 id="switcher-install-modal-title" class="modal-title">${esc(modalTitle)}</h3>
        </div>
        <button type="button" class="icon-btn" data-action="switcher-install-cancel" title="${esc(t('common.close'))}" aria-label="${esc(t('common.close'))}" ${busy ? 'disabled' : ''}>
          <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
        </button>
      </div>
      <div class="modal-body">
        ${bodyHtml}
        ${sw.installError ? `<div class="sw-notice bad"><span>${esc(sw.installError)}</span></div>` : ''}
        <div class="modal-footer">
          <button type="button" class="btn-sm" data-action="switcher-install-cancel" ${busy ? 'disabled' : ''}>${esc(t('common.cancel'))}</button>
          <button type="button" class="${confirmCls}" data-action="switcher-install-confirm" ${busy ? 'disabled' : ''}>${esc(confirmLbl)}</button>
        </div>
      </div>
    `;
    backdrop.classList.remove('hidden');
    modal.classList.remove('hidden');
  }

  function openSwitcherModal({ mode = 'install', slotId = '', slotName = '' } = {}) {
    if (isReadOnlyMode()) return;
    const sw = state.accountSwitcher;
    sw.installModalOpen = true;
    sw.modalMode = mode;
    sw.modalSlotId = slotId;
    sw.modalSlotName = slotName;
    sw.installError = '';
    renderSwitcherInstallModal();
    if (dom.switcherInstallModal) dom.switcherInstallModal.focus({ preventScroll: true });
  }

  function closeSwitcherInstallModal() {
    const sw = state.accountSwitcher;
    if (sw.installBusy) return;
    sw.installModalOpen = false;
    sw.installError = '';
    if (dom.switcherInstallBackdrop) dom.switcherInstallBackdrop.classList.add('hidden');
    if (dom.switcherInstallModal) dom.switcherInstallModal.classList.add('hidden');
  }

  async function confirmSwitcherModalAction() {
    const sw = state.accountSwitcher;
    if (sw.modalMode === 'uninstall') {
      await executeUninstallAccountSwitcher();
    } else if (sw.modalMode === 'remove') {
      await executeRemoveAccountSwitcherSlot(sw.modalSlotId);
    } else {
      await confirmInstallAccountSwitcher();
    }
  }

  async function confirmInstallAccountSwitcher() {
    if (isReadOnlyMode()) return;
    const sw = state.accountSwitcher;
    if (sw.installBusy) return;
    sw.installBusy = true;
    sw.installError = '';
    renderSwitcherInstallModal();
    try {
      const res = await postJson('/api/account-switcher/install', { confirmed: true });
      if (res?.status) sw.data = res.status;
      if (res?.ok) {
        sw.installBusy = false;
        sw.installModalOpen = false;
        sw.msg = t('accounts.switcherInstallOk');
        sw.msgTone = 'ok';
        renderSwitcherInstallModal();
        renderSettings();
        void markOnboardingSeen(['local_account_switcher']).then(() => renderOnboardingBanner());
        return;
      }
      sw.installError = res?.error || res?.errorCode || t('common.readFailed');
    } catch (err) {
      sw.installError = err.message || t('common.readFailed');
    } finally {
      sw.installBusy = false;
      renderSwitcherInstallModal();
      renderSettings();
    }
  }

  async function executeUninstallAccountSwitcher() {
    if (isReadOnlyMode()) return;
    const sw = state.accountSwitcher;
    if (sw.installBusy) return;
    sw.installBusy = true;
    sw.installError = '';
    renderSwitcherInstallModal();
    try {
      const res = await postJson('/api/account-switcher/uninstall', {});
      if (res?.status) sw.data = res.status;
      if (res?.ok) {
        sw.installBusy = false;
        sw.installModalOpen = false;
        sw.msg = t('accounts.switcherUninstallOk');
        sw.msgTone = 'ok';
        renderSwitcherInstallModal();
        renderSettings();
        void markOnboardingSeen(['local_account_switcher']).then(() => renderOnboardingBanner());
        return;
      }
      sw.installError = res?.error || res?.errorCode || t('common.readFailed');
    } catch (err) {
      sw.installError = err.message || t('common.readFailed');
    } finally {
      sw.installBusy = false;
      renderSwitcherInstallModal();
      renderSettings();
    }
  }

  if (dom.switcherInstallBackdrop) {
    dom.switcherInstallBackdrop.addEventListener('click', () => closeSwitcherInstallModal());
  }
  if (dom.switcherInstallModal) {
    dom.switcherInstallModal.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const act = btn.dataset.action;
      if (act === 'switcher-install-cancel') {
        closeSwitcherInstallModal();
      } else if (act === 'switcher-install-confirm') {
        await confirmSwitcherModalAction();
      }
    });
  }

  function getOnboardingFeatureCatalog() {
    const aqCfg = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}) };
    const accSet = state.accountsState?.settings || {};
    const cliStatus = state.autoQuota?.data?.cli || null;
    const cliKnownMissing = Boolean(cliStatus && !cliStatus.installed);
    const syncSt = syncUiRef?.getStatus ? syncUiRef.getStatus() : null;
    const syncEnabled = Boolean(syncSt?.config?.enabled);
    const syncKnown = Boolean(state.onboarding.syncStatusReady || syncSt);
    const swData = state.accountSwitcher?.data || null;
    const swEnabled = Boolean(swData?.installed && swData?.enabled && swData?.compatible);
    const swKnown = Boolean(state.onboarding.switcherStatusReady || swData);

    return [
      {
        id: 'auto_quota_alignment',
        title: t('onboarding.features.auto_quota_alignment.title'),
        loc: t('onboarding.features.auto_quota_alignment.loc'),
        help: t('autoQuota.gateHelp'),
        desc: t('onboarding.features.auto_quota_alignment.desc'),
        safety: t('onboarding.features.auto_quota_alignment.safety'),
        enabled: Boolean(aqCfg.enabled),
        kind: cliKnownMissing ? 'prereq_cli' : 'toggle',
        ready: !cliKnownMissing
      },
      {
        id: 'login_switch_watcher',
        title: t('onboarding.features.login_switch_watcher.title'),
        loc: t('onboarding.features.login_switch_watcher.loc'),
        help: t('autoQuota.loginWatcherDesc'),
        desc: t('onboarding.features.login_switch_watcher.desc'),
        safety: t('onboarding.features.login_switch_watcher.safety'),
        enabled: Boolean(aqCfg.loginWatcherEnabled),
        kind: 'toggle',
        ready: true
      },
      {
        id: 'auto_apply_fingerprint_switch',
        title: t('onboarding.features.auto_apply_fingerprint_switch.title'),
        loc: t('onboarding.features.auto_apply_fingerprint_switch.loc'),
        help: t('accounts.autoApplyFpDesc'),
        desc: t('onboarding.features.auto_apply_fingerprint_switch.desc'),
        safety: t('onboarding.features.auto_apply_fingerprint_switch.safety'),
        enabled: Boolean(accSet.autoApplyFingerprintSwitch),
        kind: 'toggle',
        ready: true
      },
      {
        id: 'local_account_switcher',
        title: t('onboarding.features.local_account_switcher.title'),
        loc: t('onboarding.features.local_account_switcher.loc'),
        help: t('accounts.switcherNotInstalledTip'),
        desc: t('onboarding.features.local_account_switcher.desc'),
        safety: t('onboarding.features.local_account_switcher.safety'),
        enabled: swEnabled,
        kind: 'jump_switcher',
        ready: true,
        pendingLoad: !swKnown
      },
      {
        id: 'cloud_sync',
        title: t('onboarding.features.cloud_sync.title'),
        loc: t('onboarding.features.cloud_sync.loc'),
        help: '',
        desc: t('onboarding.features.cloud_sync.desc'),
        safety: t('onboarding.features.cloud_sync.safety'),
        enabled: syncEnabled,
        kind: 'jump_sync',
        ready: true,
        pendingLoad: !syncKnown
      },
      ...(syncEnabled
        ? [
            {
              id: 'sync_preferences',
              title: t('onboarding.features.sync_preferences.title'),
              loc: t('onboarding.features.sync_preferences.loc'),
              help: '',
              desc: t('onboarding.features.sync_preferences.desc'),
              safety: t('onboarding.features.sync_preferences.safety'),
              enabled: Boolean(syncSt?.config?.syncPreferences),
              kind: 'toggle',
              ready: true,
              pendingLoad: !syncKnown
            }
          ]
        : [])
    ];
  }

  function computeOnboardingVisibility() {
    const seen = new Set(Array.isArray(state.config.seenOnboardingFeatures) ? state.config.seenOnboardingFeatures : []);
    const catalog = getOnboardingFeatureCatalog();
    const unseen = [];
    const autoSuppressedIds = [];
    for (const item of catalog) {
      if (seen.has(item.id)) continue;
      if (item.pendingLoad) continue;
      if (item.enabled) {
        autoSuppressedIds.push(item.id);
        continue;
      }
      unseen.push(item);
    }
    return { catalog, unseen, autoSuppressedIds, seen };
  }

  function renderOnboardingBanner() {
    const el = dom.onboardingBanner;
    if (!el) return;
    if (!state.booted || !state.configLoaded || isReadOnlyMode() || isMiniModeActive()) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const { unseen } = computeOnboardingVisibility();
    if (unseen.length === 0) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const names = unseen.slice(0, 3).map((it) => it.title).join(' · ') + (unseen.length > 3 ? '…' : '');
    const msg =
      unseen.length === 1
        ? t('onboarding.bannerSingle', { names })
        : t('onboarding.bannerMulti', { n: unseen.length, names });
    el.innerHTML = `
      <div class="onboarding-banner-main">
        <span class="onboarding-banner-dot" aria-hidden="true"></span>
        <span class="onboarding-banner-text" title="${esc(msg)}">${esc(msg)}</span>
      </div>
      <div class="onboarding-banner-actions">
        <button type="button" class="btn-xs primary" data-action="onboarding-open-modal">${esc(t('onboarding.bannerConfigureBtn'))}</button>
        <button type="button" class="btn-xs" data-action="onboarding-skip-all">${esc(t('onboarding.bannerSkipAllBtn'))}</button>
      </div>
    `;
    el.classList.remove('hidden');
  }

  function openOnboardingModal({ showAll = false } = {}) {
    if (isReadOnlyMode() || isMiniModeActive()) return;
    const { catalog, unseen } = computeOnboardingVisibility();
    const items = showAll || unseen.length === 0 ? catalog : unseen;
    const draft = {};
    for (const it of items) {
      if (it.kind === 'toggle') draft[it.id] = Boolean(it.enabled);
    }
    state.onboarding.showAll = Boolean(showAll || unseen.length === 0);
    state.onboarding.shownIds = items.map((it) => it.id);
    state.onboarding.draft = draft;
    state.onboarding.dirtyIds = new Set();
    state.onboarding.error = '';
    state.onboarding.busy = false;
    state.onboarding.open = true;
    renderOnboardingModal();
    if (dom.onboardingModal) dom.onboardingModal.focus({ preventScroll: true });
  }

  function closeOnboardingModal() {
    // Closing via X / backdrop / Escape means "remind later" — never marks unseen items as seen.
    state.onboarding.open = false;
    state.onboarding.error = '';
    if (dom.onboardingBackdrop) dom.onboardingBackdrop.classList.add('hidden');
    if (dom.onboardingModal) dom.onboardingModal.classList.add('hidden');
  }

  function renderOnboardingModal() {
    const modal = dom.onboardingModal;
    const backdrop = dom.onboardingBackdrop;
    if (!modal || !backdrop) return;
    if (!state.onboarding.open || isMiniModeActive()) {
      backdrop.classList.add('hidden');
      modal.classList.add('hidden');
      return;
    }
    const ro = isReadOnlyMode();
    const { catalog, seen } = computeOnboardingVisibility();
    const items = state.onboarding.showAll
      ? catalog
      : catalog.filter((it) => state.onboarding.shownIds.includes(it.id));
    const isIncremental = !state.onboarding.showAll && seen.size > 0;
    const safetyUrl =
      state.config.lang === 'zh-CN'
        ? 'https://github.com/xukp20/agy-lens/blob/main/docs/zh-CN/quota-safety-and-architecture.md'
        : 'https://github.com/xukp20/agy-lens/blob/main/docs/quota-safety-and-architecture.md';

    const cardsHtml = items
      .map((it) => {
        const checked = Boolean(state.onboarding.draft[it.id]);
        let ctrlHtml = '';
        if (it.kind === 'toggle') {
          ctrlHtml = `
            <label class="switch">
              <input type="checkbox" data-onb-toggle="${esc(it.id)}" ${checked ? 'checked' : ''} ${ro || state.onboarding.busy ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          `;
        } else if (it.kind === 'prereq_cli') {
          ctrlHtml = `<button type="button" class="btn-xs" data-action="onboarding-jump-settings" data-target="auto-quota" ${ro ? 'disabled' : ''}>${esc(t('onboarding.modalInstallCliBtn'))}</button>`;
        } else if (it.kind === 'jump_sync') {
          ctrlHtml = it.enabled
            ? `<span class="pill xs ok">${esc(t('onboarding.modalAlreadyOn'))}</span>`
            : `<button type="button" class="btn-xs" data-action="onboarding-jump-settings" data-target="sync" ${ro ? 'disabled' : ''}>${esc(t('onboarding.modalOpenSettingsBtn'))}</button>`;
        } else if (it.kind === 'jump_switcher') {
          ctrlHtml = it.enabled
            ? `<span class="pill xs ok">${esc(t('onboarding.modalAlreadyOn'))}</span>`
            : `<button type="button" class="btn-xs primary" data-action="onboarding-jump-settings" data-target="switcher" ${ro ? 'disabled' : ''}>${esc(t('onboarding.modalInstallSwitcherBtn'))}</button>`;
        }
        const prereqNote =
          it.kind === 'prereq_cli'
            ? `<div class="onb-card-safety" style="color:var(--warn)">${esc(t('onboarding.modalPrereqCli'))}</div>`
            : it.kind === 'jump_sync' && !it.enabled
              ? `<div class="onb-card-safety">${esc(t('onboarding.modalPrereqSync'))}</div>`
              : it.kind === 'jump_switcher' && !it.enabled
                ? `<div class="onb-card-safety">${esc(t('onboarding.modalPrereqSwitcher'))}</div>`
                : '';
        return `
          <div class="onb-card ${it.kind === 'toggle' && checked ? 'is-selected' : ''}">
            <div class="onb-card-body">
              <div class="onb-card-title">
                <span>${esc(it.title)}</span>
                ${it.help ? helpTip(it.help) : ''}
                ${it.loc ? `<span class="onb-card-loc">${esc(it.loc)}</span>` : ''}
              </div>
              <div class="onb-card-desc">${esc(it.desc)}</div>
              <div class="onb-card-safety">${esc(it.safety)}</div>
              ${prereqNote}
            </div>
            <div class="onb-card-ctrl">${ctrlHtml}</div>
          </div>
        `;
      })
      .join('');

    modal.innerHTML = `
      <div class="modal-head">
        <h3 id="onboarding-modal-title" class="modal-title">${esc(isIncremental ? t('onboarding.modalTitleIncremental') : t('onboarding.modalTitle'))}</h3>
        <button type="button" class="icon-btn" data-action="onboarding-close" aria-label="${esc(t('onboarding.modalCloseLater'))}">×</button>
      </div>
      <div class="modal-body" style="display:flex;flex-direction:column;gap:8px">
        <div class="muted-note" style="font-size:11px;line-height:1.45">${esc(t('onboarding.modalSubtitle'))}</div>
        <div class="onb-list">${cardsHtml}</div>
        ${state.onboarding.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(state.onboarding.error)}</div>` : ''}
        <div class="onb-footer">
          <a class="aq-docs-link" href="${esc(safetyUrl)}" target="_blank" rel="noopener noreferrer">${esc(t('onboarding.modalSafetyLink'))}</a>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn-sm" data-action="onboarding-skip-modal" ${ro || state.onboarding.busy ? 'disabled' : ''}>${esc(t('onboarding.modalSkipBtn'))}</button>
            <button type="button" class="btn-sm primary" data-action="onboarding-apply" ${ro || state.onboarding.busy ? 'disabled' : ''}>${esc(t('onboarding.modalApplyBtn'))}</button>
          </div>
        </div>
      </div>
    `;
    backdrop.classList.remove('hidden');
    modal.classList.remove('hidden');
  }

  async function markOnboardingSeen(idsToMark) {
    if (isReadOnlyMode()) return false;
    const { autoSuppressedIds } = computeOnboardingVisibility();
    const merged = Array.from(
      new Set([
        ...(Array.isArray(state.config.seenOnboardingFeatures) ? state.config.seenOnboardingFeatures : []),
        ...(Array.isArray(idsToMark) ? idsToMark : []),
        ...autoSuppressedIds
      ])
    );
    const ok = await saveConfigPatch({ seenOnboardingFeatures: merged });
    if (ok) {
      state.config.seenOnboardingFeatures = merged;
    }
    return ok;
  }

  async function applyOnboardingSelection() {
    if (isReadOnlyMode() || state.onboarding.busy) return;
    state.onboarding.busy = true;
    state.onboarding.error = '';
    renderOnboardingModal();
    try {
      const draft = state.onboarding.draft || {};
      const dirty = state.onboarding.dirtyIds instanceof Set ? state.onboarding.dirtyIds : new Set();
      const aqPatch = {};
      if (dirty.has('auto_quota_alignment') && 'auto_quota_alignment' in draft) {
        aqPatch.enabled = Boolean(draft.auto_quota_alignment);
      }
      if (dirty.has('login_switch_watcher') && 'login_switch_watcher' in draft) {
        aqPatch.loginWatcherEnabled = Boolean(draft.login_switch_watcher);
        if (draft.login_switch_watcher && aqPatch.enabled === undefined && !state.config.autoQuota?.enabled) {
          aqPatch.enabled = true;
        }
      }

      if (dirty.has('auto_apply_fingerprint_switch') && 'auto_apply_fingerprint_switch' in draft) {
        const res = await postJson('/api/accounts/settings', {
          autoApplyFingerprintSwitch: Boolean(draft.auto_apply_fingerprint_switch)
        });
        if (state.accountsState && res?.settings) {
          state.accountsState.settings = res.settings;
        }
      }

      if (dirty.has('sync_preferences') && 'sync_preferences' in draft) {
        await postJson('/api/sync/config', {
          syncPreferences: Boolean(draft.sync_preferences)
        });
        if (syncUiRef?.fetchSyncStatus) {
          void syncUiRef.fetchSyncStatus({ silent: true });
        }
      }

      const { autoSuppressedIds } = computeOnboardingVisibility();
      const mergedSeen = Array.from(
        new Set([
          ...(Array.isArray(state.config.seenOnboardingFeatures) ? state.config.seenOnboardingFeatures : []),
          ...(state.onboarding.shownIds || []),
          ...autoSuppressedIds
        ])
      );
      const cfgPatch = { seenOnboardingFeatures: mergedSeen };
      if (Object.keys(aqPatch).length > 0) {
        cfgPatch.autoQuota = aqPatch;
      }
      const ok = await saveConfigPatch(cfgPatch);
      if (!ok) {
        state.onboarding.error = t('common.readFailed');
        renderOnboardingModal();
        return;
      }
      state.config.seenOnboardingFeatures = mergedSeen;
      if (Object.keys(aqPatch).length > 0) {
        state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), ...aqPatch };
      }
      closeOnboardingModal();
      renderOnboardingBanner();
      renderSettings();
      renderGrid();
      if (state.config.autoQuota?.enabled) {
        void fetchAutoQuotaStatus({ forceProbe: true });
      }
    } catch (err) {
      state.onboarding.error = err.message || t('common.readFailed');
      renderOnboardingModal();
    } finally {
      state.onboarding.busy = false;
    }
  }

  async function skipOnboardingFeatures(ids) {
    if (isReadOnlyMode() || state.onboarding.busy) return;
    state.onboarding.busy = true;
    try {
      await markOnboardingSeen(ids);
      closeOnboardingModal();
      renderOnboardingBanner();
    } finally {
      state.onboarding.busy = false;
    }
  }

  if (dom.onboardingBanner) {
    dom.onboardingBanner.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const act = btn.dataset.action;
      if (act === 'onboarding-open-modal') {
        openOnboardingModal({ showAll: false });
      } else if (act === 'onboarding-skip-all') {
        const { unseen } = computeOnboardingVisibility();
        await skipOnboardingFeatures(unseen.map((it) => it.id));
      }
    });
  }

  if (dom.onboardingBackdrop) {
    dom.onboardingBackdrop.addEventListener('click', () => closeOnboardingModal());
  }

  if (dom.onboardingModal) {
    dom.onboardingModal.addEventListener('change', (e) => {
      const inp = e.target.closest('input[data-onb-toggle]');
      if (!inp) return;
      const key = inp.dataset.onbToggle;
      state.onboarding.draft[key] = Boolean(inp.checked);
      if (!(state.onboarding.dirtyIds instanceof Set)) state.onboarding.dirtyIds = new Set();
      state.onboarding.dirtyIds.add(key);
      renderOnboardingModal();
    });
    dom.onboardingModal.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const act = btn.dataset.action;
      if (act === 'onboarding-close') {
        closeOnboardingModal();
      } else if (act === 'onboarding-apply') {
        await applyOnboardingSelection();
      } else if (act === 'onboarding-skip-modal') {
        await skipOnboardingFeatures(state.onboarding.shownIds || []);
      } else if (act === 'onboarding-jump-settings') {
        const target = btn.dataset.target || '';
        const sectionKey =
          target === 'sync'
            ? 'settings:sync'
            : target === 'switcher'
              ? 'settings:login-switch'
              : 'settings:auto-quota';
        setSettingsSectionCollapsed(sectionKey, false);
        closeOnboardingModal();
        openSettings();
        setTimeout(() => {
          const secEl =
            target === 'switcher'
              ? document.getElementById('account-switcher-mount') || document.getElementById('set-section-login-switch')
              : document.getElementById(target === 'sync' ? 'set-section-sync' : 'set-section-auto-quota');
          if (secEl) secEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          if (target === 'switcher') {
            const swData = state.accountSwitcher?.data || null;
            const swEnabled = Boolean(swData?.installed && swData?.enabled && swData?.compatible);
            const canLocalInstall = swData ? swData.canLocalInstall !== false : true;
            if (!swEnabled && canLocalInstall) {
              openSwitcherModal({ mode: 'install' });
            }
          }
        }, 80);
      }
    });
  }

  function getProposalCandidateLabel(cand) {
    if (!cand) return '';
    if (cand.kind === 'detect_time') return t('switchProposal.modalCandDetectTime');
    if (cand.kind === 'watcher_event') return t('switchProposal.modalCandWatcherEvent');
    if (cand.kind === 'login_wizard') return t('switchProposal.modalCandLoginWizard');
    if (cand.kind === 'inferred_turn' || cand.label === 'first_turn_in_window') {
      return cand.kind === 'first_turn' && state.switchProposals?.proposal?.downgradedOver30m
        ? t('switchProposal.modalCandInferredTurn')
        : t('switchProposal.modalCandFirstTurn');
    }
    return t('switchProposal.modalCandWindowStart');
  }

  function renderProposalFingerprintHtml(prop) {
    const fp = prop?.observedFingerprint;
    if (!fp || typeof fp !== 'object' || Object.keys(fp).length === 0) return '';
    const ov = Array.isArray(state.quotaOverview?.byAccount)
      ? state.quotaOverview.byAccount
      : Array.isArray(state.quotaData?.byAccount)
        ? state.quotaData.byAccount
        : [];
    const fromEntry = ov.find((e) => e?.account?.id === prop.fromAccountId) || null;
    const fromSums = Array.isArray(fromEntry?.summaries)
      ? fromEntry.summaries
      : Array.isArray(state.quotaData?.summaries)
        ? state.quotaData.summaries
        : [];
    const liveBuckets = Array.isArray(prop?.observedBuckets) && prop.observedBuckets.length > 0
      ? prop.observedBuckets
      : Array.isArray(state.accSwitchForm?.detectResult?.buckets)
        ? state.accSwitchForm.detectResult.buckets
        : [];

    const rows = Object.entries(fp).map(([key, obsReset]) => {
      const [pool, win] = key.split('|');
      const curSum = fromSums.find((s) => s.pool === pool && s.windowType === win) || null;
      const curReset = curSum?.cycleResetAt ?? null;
      const curRem =
        curSum?.projectedRemainingPct != null
          ? curSum.projectedRemainingPct
          : curSum?.latestAnchor?.remainingPct ?? null;
      const liveB = liveBuckets.find((b) => b.pool === pool && b.windowType === win) || null;
      const deltaStr =
        curRem != null && liveB?.remainingPct != null
          ? `${Math.round(curRem)}% → ${Math.round(liveB.remainingPct)}% (${liveB.remainingPct - curRem >= 0 ? '+' : ''}${Math.round(liveB.remainingPct - curRem)}%)`
          : curRem != null
            ? `${Math.round(curRem)}%`
            : liveB?.remainingPct != null
              ? `→ ${Math.round(liveB.remainingPct)}%`
              : '—';

      const deltaDiff = curRem != null && liveB?.remainingPct != null ? Math.round(liveB.remainingPct - curRem) : null;
      const deltaTone = deltaDiff == null ? '' : deltaDiff > 0 ? 'ok' : deltaDiff < 0 ? 'warn' : '';
      return `
        <div class="prop-fp-card num">
          <div class="prop-fp-card-head">
            <span class="prop-fp-pool"><strong>${esc(poolLabel(pool))}</strong> <span class="prop-fp-win mono">${esc(win)}</span></span>
            <span class="prop-fp-delta mono ${deltaTone}">${esc(deltaStr)}</span>
          </div>
          <div class="prop-fp-kv-grid">
            <span class="prop-fp-k">${esc(t('switchProposal.modalObservedReset'))}</span>
            <span class="prop-fp-v mono">${esc(fmtTimeShort(obsReset))}</span>
            <span class="prop-fp-k">${esc(t('switchProposal.modalCurrentReset'))}</span>
            <span class="prop-fp-v muted mono">${esc(curReset ? fmtTimeShort(curReset) : '—')}</span>
          </div>
        </div>
      `;
    });

    return `
      <div class="prop-fp-box">
        <div class="prop-fp-title">${esc(t('switchProposal.modalFingerprintTitle'))}</div>
        <div class="prop-fp-grid">${rows.join('')}</div>
      </div>
    `;
  }

  function renderSwitchProposalModal() {
    const modal = dom.switchProposalModal;
    const backdrop = dom.switchProposalBackdrop;
    if (!modal || !backdrop) return;
    const pm = state.proposalModal;
    const prop = pm.proposalSnapshot || state.switchProposals?.proposal || null;
    if (!pm.open || !prop) {
      backdrop.classList.add('hidden');
      modal.classList.add('hidden');
      return;
    }
    const liveProp = state.switchProposals?.proposal || null;
    const isStale = Boolean(
      pm.staleProposal ||
        (pm.proposalId &&
          (!liveProp ||
            liveProp.id !== pm.proposalId ||
            Number(liveProp.observedAt || 0) !== Number(prop.observedAt || 0) ||
            Number(liveProp.revision || 1) !== Number(prop.revision || 1)))
    );

    const activeAccounts = getActiveAccountsList();
    const isNewEmail = prop.kind === 'new_email';
    const cands = Array.isArray(prop.candidates) ? prop.candidates.slice(0, 2) : [];
    const tierOptions = [
      { value: 'unknown', label: t('accounts.tiers.unknown') },
      { value: 'pro', label: t('accounts.tiers.pro') },
      { value: 'ultra_5x', label: t('accounts.tiers.ultra_5x') },
      { value: 'ultra_20x', label: t('accounts.tiers.ultra_20x') },
      { value: 'pro_trial', label: t('accounts.tiers.pro_trial') },
      { value: 'free', label: t('accounts.tiers.free') },
      { value: 'custom', label: t('accounts.tiers.custom') }
    ];
    const curTierItem = tierOptions.find((o) => o.value === pm.createTier) || tierOptions[0];
    const fromName = getAccountDisplayName(prop.fromAccountId || 'default');

    const modeTabsHtml = isNewEmail
      ? `<div class="seg" style="width:100%">
           <button type="button" style="flex:1" class="${pm.mode === 'create' ? 'active' : ''}" data-action="set-prop-mode" data-mode="create">${esc(t('switchProposal.modalModeCreate'))}</button>
           <button type="button" style="flex:1" class="${pm.mode === 'bind' ? 'active' : ''}" data-action="set-prop-mode" data-mode="bind">${esc(t('switchProposal.modalModeBind'))}</button>
         </div>`
      : '';

    const targetBodyHtml =
      pm.mode === 'create'
        ? `<div class="acc-inline-box">
             <div class="field">
               <label for="prop-create-name">${esc(t('accounts.nameLabel'))}</label>
               <input id="prop-create-name" type="text" maxlength="48" value="${esc(pm.createName)}" required>
             </div>
             <div class="acc-inline-grid">
               <div class="field">
                 <label for="prop-create-email">${esc(t('accounts.emailLabel'))}</label>
                 <input id="prop-create-email" type="email" maxlength="160" value="${esc(pm.createEmail)}">
               </div>
               <div class="field">
                 <label>${esc(t('accounts.tierLabel'))}</label>
                 ${renderCustomDropdown({
                   id: 'prop-create-tier',
                   label: curTierItem.label,
                   items: tierOptions,
                   activeVal: curTierItem.value,
                   pickAction: 'pick-prop-create-tier',
                   fullWidth: true,
                   small: true
                 })}
               </div>
             </div>
             <div class="field">
               <label>${esc(t('accounts.colorLabel'))}</label>
               <div class="acc-swatch-row">${ACCOUNT_PALETTE.map(
                 (hex) =>
                   `<button type="button" class="acc-swatch ${safeColor(pm.createColor).toLowerCase() === hex ? 'active' : ''}" style="background:${hex}" data-action="pick-prop-create-color" data-color="${hex}" aria-label="${hex}"></button>`
               ).join('')}</div>
             </div>
           </div>`
        : `<div class="field">
             <label>${esc(t('switchProposal.modalTargetAccount'))}</label>
             <div class="acc-target-picker">
               ${activeAccounts
                 .map((a) => {
                   const propEmailNorm = String(prop.email || '').trim().toLowerCase();
                   const accEmailNorm = String(a.externalEmail || '').trim().toLowerCase();
                   const emailConflict = Boolean(pm.mode === 'bind' && propEmailNorm && accEmailNorm && accEmailNorm !== propEmailNorm);
                   const selected = !emailConflict && pm.accountId === a.id;
                   const isRec = !emailConflict && a.id === prop.suggestedAccountId;
                   return `<button type="button" class="acc-target-chip ${selected ? 'active' : ''} ${isRec ? 'recommended' : ''}" data-action="set-prop-target" data-account-id="${esc(a.id)}" ${emailConflict ? 'disabled' : ''}>
                     <span class="acc-dot" style="background:${safeColor(a.color)}"></span>
                     <span class="truncate">${esc(a.name)}</span>
                     ${a.externalEmail ? `<span class="muted-note mono" style="font-size:9.5px">${esc(a.externalEmail)}</span>` : ''}
                   </button>`;
                 })
                 .join('')}
             </div>
             ${prop.email ? `<div class="muted-note" style="font-size:10.5px">${esc(t('switchProposal.modalBindEmailNote', { email: prop.email }))}</div>` : ''}
           </div>`;

    const candsHtml = `
      <div class="field">
        <label>${esc(t('switchProposal.modalCandidateTime'))}</label>
        <div class="prop-cand-list">
          ${cands
            .map(
              (c, idx) => `<button type="button" class="prop-cand-item ${pm.candKey === String(idx) ? 'active' : ''}" data-action="set-prop-cand" data-key="${idx}">
                <span class="prop-cand-lbl">${esc(getProposalCandidateLabel(c))}</span>
                <span class="mono num">${esc(fmtTimeShort(c.ts))}</span>
              </button>`
            )
            .join('')}
          <button type="button" class="prop-cand-item ${pm.candKey === 'custom' ? 'active' : ''}" data-action="set-prop-cand" data-key="custom">
            <span class="prop-cand-lbl">${esc(t('switchProposal.modalCandCustom'))}</span>
          </button>
        </div>
        ${
          pm.candKey === 'custom'
            ? `<input id="prop-custom-time" type="datetime-local" value="${esc(pm.customAt)}" style="margin-top:4px">`
            : ''
        }
      </div>
    `;

    modal.innerHTML = `
      <div class="modal-head">
        <div class="modal-title-wrap">
          <h3 id="switch-proposal-modal-title" class="modal-title">${esc(t('switchProposal.modalTitle'))}</h3>
          <span class="pill xs warn">${esc(prop.level || 'B')}</span>
          <span class="pill xs outline">${esc(prop.origin || 'auto_fingerprint')}</span>
        </div>
        <button type="button" class="icon-btn" data-action="close-proposal-modal" aria-label="${esc(t('common.cancel'))}">
          <svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
        </button>
      </div>
      <form id="switch-proposal-form" class="modal-body">
        <div class="prop-meta-bar">
          <span>${esc(t('switchProposal.modalFromTo', { from: fromName }))}</span>
          ${prop.email ? `<span class="mono">${esc(prop.email)}${prop.planTier ? ` (${esc(prop.planTier)})` : ''}</span>` : ''}
        </div>
        ${renderProposalFingerprintHtml(prop)}
        ${modeTabsHtml}
        ${targetBodyHtml}
        ${candsHtml}
        <div class="field">
          <label>${esc(t('switchProposal.modalScopeLabel'))}</label>
          <div class="seg" style="width:100%">
            <button type="button" style="flex:1" class="${pm.source === 'all' ? 'active' : ''}" data-action="set-prop-scope" data-scope="all">${esc(t('accounts.scopeAll'))}</button>
            <button type="button" style="flex:1" class="${pm.source === 'cli' ? 'active' : ''}" data-action="set-prop-scope" data-scope="cli">${esc(t('accounts.scopeCli'))}</button>
          </div>
        </div>
        ${
          isStale
            ? `<div class="banner error" style="margin:0;padding:5px 7px;display:flex;align-items:center;justify-content:space-between;gap:6px">
                 <span>${esc(t('switchProposal.staleProposalError'))}</span>
                 ${liveProp ? `<button type="button" class="btn-xs primary" data-action="reload-stale-proposal">${esc(t('switchProposal.reloadProposalBtn'))}</button>` : ''}
               </div>`
            : ''
        }
        ${pm.error ? `<div class="banner error" style="margin:0;padding:5px 7px">${esc(pm.error)}</div>` : ''}
        <div class="modal-footer">
          <button type="button" class="btn-sm" data-action="modal-dismiss-proposal" ${pm.busy || isStale ? 'disabled' : ''}>${esc(t('switchProposal.modalDismissBtn'))}</button>
          <button type="submit" class="btn-sm primary" ${pm.busy || isStale ? 'disabled' : ''}>${esc(pm.busy ? t('switchProposal.modalConfirming') : t('switchProposal.modalConfirmBtn'))}</button>
        </div>
      </form>
    `;

    backdrop.classList.remove('hidden');
    modal.classList.remove('hidden');
  }

  function getUpdateInstallLabel(kind) {
    if (kind === 'git') return t('update.installGit');
    if (kind === 'builtin') return t('update.installBuiltin');
    return t('update.installTarball');
  }

  function getUpdateBlockedMessage(reason) {
    if (!reason) return '';
    return t(`update.blocked.${reason}`);
  }

  function positionUpdatePopover() {
    if (!dom.updatePopover || !dom.btnUpdatePill) return;
    const pad = 10;
    const aRect = dom.btnUpdatePill.getBoundingClientRect();
    const pRect = dom.updatePopover.getBoundingClientRect();
    let x = aRect.left;
    let y = aRect.bottom + 6;
    if (x + pRect.width > window.innerWidth - pad) {
      x = window.innerWidth - pRect.width - pad;
    }
    if (x < pad) x = pad;
    if (y + pRect.height > window.innerHeight - pad) {
      y = Math.max(pad, window.innerHeight - pRect.height - pad);
    }
    dom.updatePopover.style.left = `${Math.round(x)}px`;
    dom.updatePopover.style.top = `${Math.round(y)}px`;
  }

  function renderUpdateUI() {
    const u = state.update.data;
    const diskVer = typeof window.__AGY_LENS_DISK_VERSION__ === 'string' ? window.__AGY_LENS_DISK_VERSION__ : '';
    const hasMismatch = Boolean(diskVer && state.runningVersion && diskVer !== state.runningVersion);

    // 1. Header pill (shown only when an undismissed, auto-pushable update exists)
    const showPill = Boolean(
      u &&
        u.hasUpdate &&
        !u.manualOnly &&
        u.latestVersion &&
        u.latestVersion !== state.config.dismissedUpdateVersion
    );
    if (showPill && dom.btnUpdatePill) {
      dom.btnUpdatePill.textContent = t('update.pillLabel', { ver: u.latestVersion });
      dom.btnUpdatePill.title = t('update.pillTitle', { ver: u.latestVersion });
      dom.btnUpdatePill.classList.remove('hidden');
      dom.btnUpdatePill.classList.toggle('ready', Boolean(u.stagedVersion === u.latestVersion));
      dom.btnUpdatePill.setAttribute('aria-expanded', state.update.popoverOpen ? 'true' : 'false');
    } else if (dom.btnUpdatePill) {
      dom.btnUpdatePill.classList.add('hidden');
      state.update.popoverOpen = false;
    }

    // 2. Top status banner (restarting / fallback / version mismatch / one-time just-updated notice)
    if (dom.updateBanner) {
      if (state.update.restartMsg) {
        dom.updateBanner.innerHTML = `
          <span class="update-banner-text">${esc(state.update.restartMsg)}</span>
          ${state.update.restartFallback ? `<button type="button" class="btn-sm" data-action="reload-page">${esc(t('update.reloadBtn'))}</button>` : ''}
        `;
        dom.updateBanner.classList.remove('hidden');
      } else if (hasMismatch) {
        dom.updateBanner.innerHTML = `
          <span class="update-banner-text">${esc(t('update.mismatchBanner', { disk: diskVer }))}</span>
          <button type="button" class="btn-sm primary" data-action="reload-page">${esc(t('update.reloadBtn'))}</button>
        `;
        dom.updateBanner.classList.remove('hidden');
      } else if (state.staleAssetsSig && LOADED_ASSET_SIG && state.staleAssetsSig !== LOADED_ASSET_SIG) {
        dom.updateBanner.innerHTML = `
          <span class="update-banner-text">${esc(t('update.assetsUpdatedBanner'))}</span>
          <button type="button" class="btn-sm primary" data-action="reload-page">${esc(t('update.reloadBtn'))}</button>
        `;
        dom.updateBanner.classList.remove('hidden');
      } else if (u && u.justUpdated && u.justUpdated.to) {
        dom.updateBanner.innerHTML = `
          <span class="update-banner-text">${esc(t('update.justUpdatedBanner', { to: u.justUpdated.to, from: u.justUpdated.from || '?' }))}</span>
          <button type="button" class="btn-sm" data-action="ack-just-updated">${esc(t('update.ackBtn'))}</button>
        `;
        dom.updateBanner.classList.remove('hidden');
      } else {
        dom.updateBanner.classList.add('hidden');
      }
    }

    // 3. Floating Update Details Popover
    if (!dom.updatePopover) return;
    if (!state.update.popoverOpen || !showPill) {
      dom.updatePopover.classList.add('hidden');
      return;
    }

    const isStaged = u.stagedVersion === u.latestVersion;
    const isBusy = state.update.applying || u.staging;
    const ctaLabel = state.update.applying
      ? t('update.applying')
      : isStaged
        ? t('update.restartBtn', { ver: u.latestVersion })
        : t('update.applyBtn');
    const copyLabel =
      state.update.copyStatus === 'copied'
        ? t('common.copied')
        : state.update.copyStatus === 'failed'
          ? t('common.copyFailed')
          : t('update.copyCmd');

    dom.updatePopover.innerHTML = `
      <div class="upd-pop-head">
        <div class="upd-pop-title-wrap">
          <span class="upd-pop-title">${esc(t('update.popTitle'))}</span>
          <span class="upd-pop-ver mono">v${esc(u.currentVersion)} → v${esc(u.latestVersion)}</span>
        </div>
        <button type="button" class="obs-pop-close" data-action="close-update-popover" aria-label="${esc(t('obs.popClose'))}">×</button>
      </div>
      ${isStaged ? `<div class="upd-pop-pill ok">${esc(t('update.stagedReady'))}</div>` : ''}
      ${u.staging && !isStaged ? `<div class="upd-pop-pill">${esc(t('update.staging'))}</div>` : ''}
      ${u.requiresHostRestart ? `<div class="upd-pop-pill warn">${esc(t('update.hostRestartNote'))}</div>` : ''}
      ${!u.canAutoApply ? `<div class="upd-pop-pill warn">${esc(getUpdateBlockedMessage(u.blockedReason))}</div>` : ''}
      <div class="upd-pop-notes">${esc((u.releaseNotes || '').trim() || t('update.noNotes'))}</div>
      <div class="upd-pop-actions">
        ${
          u.canAutoApply
            ? `<button type="button" class="btn-sm primary" data-action="apply-update" ${isBusy ? 'disabled' : ''}>${esc(ctaLabel)}</button>`
            : `<button type="button" class="btn-sm primary" data-action="copy-update-cmd">${esc(copyLabel)}</button>`
        }
        <button type="button" class="btn-sm" data-action="dismiss-update" data-ver="${esc(u.latestVersion)}">${esc(t('update.skipBtn'))}</button>
        <a class="btn-sm upd-pop-link" href="${esc(u.releaseUrl)}" target="_blank" rel="noopener noreferrer">${esc(t('update.viewGithub'))}</a>
      </div>
    `;
    dom.updatePopover.classList.remove('hidden');
    positionUpdatePopover();
  }

  async function fetchUpdateStatus() {
    try {
      state.update.data = await getJson('/api/update/status');
      state.update.lastFetchedAt = Date.now();
      renderUpdateUI();
      if (state.settingsOpen) renderSettingsIfNotEditing();
      if (
        state.update.data?.justUpdated &&
        (!state.configLoaded || !state.analytics || state.analyticsError || state.sessionError)
      ) {
        refreshAll(true);
      }
    } catch {
      // silent if offline or endpoint unsupported (e.g. older demo server)
    }
  }

  async function triggerUpdateCheck() {
    if (isReadOnlyMode() || state.update.checking) return;
    state.update.checking = true;
    if (state.settingsOpen) renderSettings();
    try {
      state.update.data = await postJson('/api/update/check', {});
    } catch (err) {
      if (state.update.data) state.update.data.lastError = err.message;
    } finally {
      state.update.checking = false;
      renderUpdateUI();
      if (state.settingsOpen) {
        renderSettingsIfNotEditing();
        if (state.pendingSettingsRerender) {
          const checkBtn = dom.settingsBody?.querySelector?.('[data-action="check-update"]');
          if (checkBtn) {
            checkBtn.disabled = isReadOnlyMode();
            checkBtn.textContent = t('update.checkBtn');
          }
        }
      }
    }
  }

  async function pollForRestartCompletion(prevVersion, targetVersion) {
    const deadline = Date.now() + 12000;
    let sawDown = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 800));
      try {
        const res = await apiRequest('/api/health', { cache: 'no-store' });
        if (res.ok) {
          const h = await res.json();
          if (h && h.ok && (sawDown || (h.version && h.version !== prevVersion))) {
            window.location.reload();
            return;
          }
        }
      } catch {
        sawDown = true;
      }
    }
    state.update.restartMsg = t('update.reopenFallback', { ver: targetVersion });
    state.update.restartFallback = true;
    state.update.applying = false;
    state.update.rollingBack = false;
    renderUpdateUI();
    if (state.settingsOpen) renderSettings();
  }

  async function triggerUpdateApply() {
    if (isReadOnlyMode() || state.update.applying) return;
    const prevVersion = state.update.data?.currentVersion || state.runningVersion;
    const targetVersion = state.update.data?.latestVersion || '';
    state.update.applying = true;
    state.update.popoverOpen = false;
    state.update.restartFallback = false;
    state.update.restartMsg = t('update.restartingBanner', { ver: targetVersion });
    renderUpdateUI();
    if (state.settingsOpen) renderSettings();
    try {
      const res = await postJson('/api/update/apply', {});
      pollForRestartCompletion(prevVersion, res.updatedTo || targetVersion);
    } catch (err) {
      state.update.applying = false;
      state.update.restartMsg = '';
      if (state.update.data) state.update.data.lastError = err.message;
      renderUpdateUI();
      if (state.settingsOpen) renderSettings();
    }
  }

  async function triggerUpdateRollback() {
    if (isReadOnlyMode() || state.update.rollingBack) return;
    const prevVersion = state.update.data?.currentVersion || state.runningVersion;
    const targetVersion = state.update.data?.rollbackVersion || '';
    state.update.rollingBack = true;
    state.update.restartFallback = false;
    state.update.restartMsg = t('update.rollingBackBanner', { ver: targetVersion });
    renderUpdateUI();
    if (state.settingsOpen) renderSettings();
    try {
      const res = await postJson('/api/update/rollback', {});
      pollForRestartCompletion(prevVersion, res.rollbackTo || targetVersion);
    } catch (err) {
      state.update.rollingBack = false;
      state.update.restartMsg = '';
      if (state.update.data) state.update.data.lastError = err.message;
      renderUpdateUI();
      if (state.settingsOpen) renderSettings();
    }
  }


  // =========================================================================
  // 9b. Wire Extracted UI Modules (Native ESM, Zero Build)
  // =========================================================================
  const { getLang, t } = createI18n({ state, normalizeLang });
  const fmt = createFormatHelpers({ state, DEFAULT_CONFIG, t });
  const {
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
  } = fmt;

  const obsUi = createObservatoryUi({
    state,
    dom,
    DEFAULT_CONFIG,
    t,
    renderCustomDropdown,
    fmt,
  });
  const {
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
  } = obsUi;

  let settingsUiRef = null;
  let analyticsUiRef = null;
  const miniUiRef = typeof createMiniUi === 'function' ? createMiniUi({ state, t, isReadOnlyMode, fmt }) : null;

  const quotaUi = createQuotaUi({
    state,
    t,
    isReadOnlyMode,
    renderCustomDropdown,
    renderQuotaAutoBar: () => settingsUiRef.renderQuotaAutoBar(),
    fmt,
  });
  const {
    renderQuotaBudget,
    buildQuotaDetailPopoverHtml,
    formatPromoLabel,
    formatCalibReason,
  } = quotaUi;

  analyticsUiRef = createAnalyticsUi({
    apiRequest,
    state,
    getLang,
    t,
    isStandaloneMode,
    isReadOnlyMode,
    renderCustomDropdown,
    formatPromoLabel,
    fmt,
  });
  const {
    getReqSpeedAggMode,
    renderSessionPickerHtml,
    renderLiveContext,
    renderCacheDiagnostics,
    renderIoFlow,
    renderModelCost,
    renderCalendarTrends,
    renderRequestSpeed,
  } = analyticsUiRef;

  const syncUiRef =
    typeof window.__AGY_LENS_MODULES__?.createSyncUi === 'function'
      ? window.__AGY_LENS_MODULES__.createSyncUi({
          state,
          getLang,
          getJson,
          postJson,
          isReadOnlyMode,
          renderCustomDropdown,
          copyTextWithFallback,
          renderSettings: () => renderSettings(),
          renderGrid: () => renderGrid(),
          refreshAll: () => refreshAll(),
          onPersistCollapsed: (k, v) => setSettingsSectionCollapsed(k, v),
          fmt,
        })
      : null;

  settingsUiRef = createSettingsUi({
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
    renderHeader: () => renderHeader(),
    renderGrid: () => renderGrid(),
    renderMiniView: () => renderMiniView(),
    isMiniModeActive: () => isMiniModeActive(),
    getEffectiveTwoColPrefs: () => getEffectiveTwoColPrefs(),
    toggleMiniMode: (mode) => toggleMiniMode(mode),
    openPopoutModal: () => openPopoutModal(),
    fetchCompanionStatus: (opts) => fetchCompanionStatus(opts),
    saveCompanionConfig: (patch) => saveCompanionConfig(patch),
    schedulePersistUiState: (patch) => schedulePersistUiState(patch),
    copyTextWithFallback,
    renderAccountSwitchPopover: () => renderAccountSwitchPopover(),
    renderSwitchBanners: () => renderSwitchBanners(),
    renderDetailFooter: quotaUi.renderDetailFooter,
    renderSettingsSyncSection: () => (syncUiRef ? syncUiRef.renderSettingsSyncSection() : ''),
    fetchSwitchProposals: (opts) => fetchSwitchProposals(opts),
    getRecentUnboundIdentity: () => getRecentUnboundIdentity(),
    getReqSpeedAggMode: () => getReqSpeedAggMode(),
    formatPromoLabel,
    fmt,
  });
  const {
    renderSettings,
    renderSettingsIfNotEditing,
    fetchAutoQuotaStatus,
    triggerAgyCliInstall,
    triggerAgyCliUpdate,
    triggerAutoQuotaSync,
    renderQuotaAutoBar,
    renderAll,
  } = settingsUiRef;

  // =========================================================================
  // 17. Rendering: Main Modules Grid
  // =========================================================================
  function isEditingGridFormElement(el) {
    return Boolean(
      el &&
        el.closest &&
        (el.closest('#quota-anchor-form') ||
          el.closest('.anchor-edit-inline') ||
          el.closest('.session-acc-editor') ||
          el.closest('[data-obs-gap-input="1"]'))
    );
  }

  function renderGrid() {
    syncQuotaAccount();
    if (state.pinnedHelpEl && dom.modulesGrid?.contains?.(state.pinnedHelpEl)) {
      dismissHelpPin();
    }
    if (isMiniModeActive()) {
      state.pendingGridRelayout = false;
      syncStandardLayoutState(0);
      renderMiniView();
      return;
    }
    state.pendingGridRelayout = false;
    const enabledIds = getActiveStandardModuleIds();
    syncStandardLayoutState(enabledIds.length);

    if (enabledIds.length === 0) {
      dom.modulesGrid.classList.remove('is-wide-cols');
      dom.modulesGrid.innerHTML = '';
      dom.emptyModules.classList.remove('hidden');
      return;
    }
    dom.emptyModules.classList.add('hidden');

    const renderers = {
      'live-context': renderLiveContext,
      'cache-diagnostics': renderCacheDiagnostics,
      'io-flow': renderIoFlow,
      'model-cost': renderModelCost,
      'calendar-trends': renderCalendarTrends,
      'cache-observatory': renderCacheObservatory,
      'request-speed': renderRequestSpeed,
      'quota-budget': renderQuotaBudget
    };

    const LOCAL_ONLY_MODULES = new Set([
      'live-context',
      'cache-diagnostics',
      'cache-observatory',
      'request-speed',
    ]);
    const hasSyncPeers = Boolean(syncUiRef && syncUiRef.getActivePeers().length > 0);
    const nonLocalScope = (state.deviceScope || 'local_only') !== 'local_only';

    const renderCard = (id) => {
      const expanded = isCardExpandedForView(id);
      const res = renderers[id](expanded);
      let extraScopePill = '';
      if (hasSyncPeers && id === 'quota-budget') {
        const syncWarn = syncUiRef?.getPriorityWarning?.()?.primary;
        const anyIncomplete = (state.quotaData?.summaries || []).some(
          (s) => s.syncSpendSplit && s.syncSpendSplit.calibrationComplete === false
        );
        extraScopePill = `<span class="pill xs accent" title="${esc(syncUiRef.L('quotaGlobalTag'))}">${esc(syncUiRef.L('quotaGlobalTag'))}</span>`;
        if (syncWarn) {
          extraScopePill += `<span class="pill xs ${syncWarn.tone === 'error' ? 'err' : 'warn'}" title="${esc(syncWarn.text)}">${syncWarn.icon}</span>`;
        } else if (anyIncomplete) {
          extraScopePill += `<span class="pill xs warn" title="${esc(syncUiRef.L('calibIncomplete'))}">~</span>`;
        }
      } else if (hasSyncPeers && nonLocalScope && LOCAL_ONLY_MODULES.has(id)) {
        extraScopePill = `<span class="pill xs outline">${esc(syncUiRef.L('localOnlyTag'))}</span>`;
      }
      return `
        <section class="card ${expanded ? 'expanded' : ''}" data-module="${esc(id)}">
          <div class="card-head" data-action="toggle-card" data-module="${esc(id)}" role="button" tabindex="0" aria-expanded="${expanded}">
            <div class="card-head-left">
              <h2 class="card-title">${esc(t(`modules.${id}.title`))}</h2>
              ${helpTip(t(`modules.${id}.headHelp`))}
              ${extraScopePill}
              ${res.badges || ''}
            </div>
            <div class="card-head-right">
              <svg class="icon chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
            </div>
          </div>
          <div class="card-body">${res.body}</div>
        </section>
      `;
    };

    const historyScroll = dom.modulesGrid.querySelector('[data-history="anchors"]')?.scrollTop;
    if (state.twoColActive && enabledIds.length > 1) {
      const leftCards = [];
      const rightCards = [];
      enabledIds.forEach((id, idx) => {
        if (idx % 2 === 0) leftCards.push(renderCard(id));
        else rightCards.push(renderCard(id));
      });
      dom.modulesGrid.classList.add('is-wide-cols');
      dom.modulesGrid.innerHTML = `<div class="modules-col">${leftCards.join('')}</div><div class="modules-col">${rightCards.join('')}</div>`;
    } else {
      dom.modulesGrid.classList.remove('is-wide-cols');
      dom.modulesGrid.innerHTML = enabledIds.map(renderCard).join('');
    }
    if (historyScroll) {
      const history = dom.modulesGrid.querySelector('[data-history="anchors"]');
      if (history) history.scrollTop = historyScroll;
    }
    syncPinnedObsPopover();
    syncPinnedQuotaPopover();
    syncObsScatterStripScroll();
  }


  // =========================================================================
  // 19. Interactive Event Handlers & Clipboard
  // =========================================================================
  function openSettings() {
    dismissHelpPin();
    dismissQuotaDetailPopover();
    closeCustomDropdown();
    if (state.accSwitchOpen) {
      state.accSwitchOpen = false;
      renderAccountSwitchPopover();
    }
    if (state.accFilterOpen) {
      state.accFilterOpen = false;
      renderAccountFilterMenu();
    }
    state.accSettings.error = '';
    state.accSettings.msg = '';
    state.globalResetUi.error = '';
    state.globalResetUi.msg = '';
    state.settingsOpen = true;
    dom.btnSettings.setAttribute('aria-expanded', 'true');
    dom.settingsBackdrop.classList.remove('hidden');
    dom.settingsDrawer.classList.remove('hidden');
    renderSettings();
    dom.settingsDrawer.focus({ preventScroll: true });
    fetchUpdateStatus();
    if (syncUiRef) void syncUiRef.fetchSyncStatus({ silent: false });
    void fetchCompanionStatus({ syncDrafts: !state.popout.open });
    if (!state.autoQuota.providersData && !state.autoQuota.providersLoading) {
      fetchAutoQuotaProviders();
    }
    void fetchCliWizardStatus();
    void fetchAccountSwitcherStatus();
    fetchSwitchProposals({ silent: true });
    if (state.config.autoQuota?.enabled) fetchAutoQuotaStatus();
    if (isMultiAccountActive()) void ensureQuotaOverviewByAccount({ force: true });
    else void fetchCompactQuota().then(renderSettingsIfNotEditing).catch(() => {});
    if (!state.pricing.data && !state.pricing.loading && !state.pricing.prefetching) {
      state.pricing.prefetching = true;
      getJson('/api/pricing')
        .then((d) => {
          if (!state.pricing.data) {
            state.pricing.data = d;
            renderSettingsIfNotEditing();
          }
        })
        .catch(() => {})
        .finally(() => {
          state.pricing.prefetching = false;
        });
    }
    if (!state.quotaEstimation.loaded && !state.quotaEstimation.loading) {
      fetchQuotaEstimationSettings({ silent: true });
    }
    if (!state.quotaPriors.data && !state.quotaPriors.loading && !state.quotaPriors.prefetching) {
      state.quotaPriors.prefetching = true;
      loadQuotaPriors({ silent: true }).finally(() => {
        state.quotaPriors.prefetching = false;
      });
    }
  }

  function closeSettings() {
    dismissHelpPin();
    closeCustomDropdown();
    state.settingsOpen = false;
    delete state.quotaDetails.switches;
    delete state.quotaDetails.resets;
    dom.btnSettings.setAttribute('aria-expanded', 'false');
    dom.settingsBackdrop.classList.add('hidden');
    dom.settingsDrawer.classList.add('hidden');
  }

  function initTierPriorDrafts(priorsData) {
    const drafts = {};
    for (const tier of ['pro', 'ultra_5x', 'ultra_20x']) {
      for (const pool of ['gemini', '3p']) {
        for (const entryKey of ['7d', '5h', 'ratio7dTo5h']) {
          const entry = priorsData?.tiers?.[tier]?.[pool]?.[entryKey] ?? null;
          const val = entry ? (entryKey === 'ratio7dTo5h' ? entry.value : entry.usd) : null;
          drafts[`${tier}.${pool}.${entryKey}`] = val != null ? String(val) : '';
        }
      }
    }
    state.quotaPriors.drafts = drafts;
  }

  async function fetchQuotaEstimationSettings({ silent = false } = {}) {
    const qe = state.quotaEstimation;
    if (qe.loading) return;
    qe.loading = true;
    try {
      const res = await getJson('/api/quota/estimation-settings');
      if (res && typeof res === 'object') {
        qe.data = { ...qe.data, ...res };
        qe.loaded = true;
      }
      if (!silent) qe.error = '';
    } catch (err) {
      if (!silent) qe.error = err.message;
    } finally {
      qe.loading = false;
      renderGrid();
      renderSettingsIfNotEditing();
    }
  }

  async function updateQuotaEstimationSettings(patch) {
    if (isReadOnlyMode()) return;
    const qe = state.quotaEstimation;
    const prev = { ...qe.data };
    qe.data = { ...qe.data, ...patch };
    qe.saving = true;
    qe.error = '';
    renderGrid();
    if (state.settingsOpen) renderSettings();
    try {
      const next = await postJson('/api/quota/estimation-settings', patch);
      if (next && typeof next === 'object') {
        qe.data = { ...qe.data, ...next };
        qe.loaded = true;
      }
      await refreshQuotaOnly();
    } catch (err) {
      qe.data = prev;
      qe.error = err.message;
    } finally {
      qe.saving = false;
      renderGrid();
      if (state.settingsOpen) renderSettings();
    }
  }

  async function loadQuotaPriors({ silent = false } = {}) {
    const qp = state.quotaPriors;
    qp.loading = true;
    if (!silent) qp.error = '';
    if (!silent && state.settingsOpen) renderSettings();
    try {
      const data = await getJson('/api/quota/priors');
      qp.data = data;
      qp.error = '';
      initTierPriorDrafts(data);
    } catch (err) {
      if (!silent || !qp.data) qp.error = err.message;
    } finally {
      qp.loading = false;
      if (state.settingsOpen) renderSettingsIfNotEditing();
    }
  }

  async function saveQuotaPriorOverrides() {
    if (isReadOnlyMode()) return;
    const qp = state.quotaPriors;
    if (qp.saving || qp.syncing || !qp.data) return;
    qp.error = '';
    qp.msg = '';
    qp.msgTone = '';

    const tiersPatch = {};
    let hasChanges = false;
    const tierNames = { pro: 'Pro', ultra_5x: 'Ultra 5×', ultra_20x: 'Ultra 20×' };
    const poolNames = { gemini: 'Gemini', '3p': t('quota.pool3p') };

    for (const tier of ['pro', 'ultra_5x', 'ultra_20x']) {
      for (const pool of ['gemini', '3p']) {
        for (const entryKey of ['7d', '5h', 'ratio7dTo5h']) {
          const key = `${tier}.${pool}.${entryKey}`;
          const rawStr = String(qp.drafts?.[key] ?? '').trim();
          const effEntry = qp.data.tiers?.[tier]?.[pool]?.[entryKey] ?? null;
          const effSrc = qp.data.entrySources?.[tier]?.[pool]?.[entryKey] || qp.data.baseSource || 'bundled';
          const effNum = effEntry ? (entryKey === 'ratio7dTo5h' ? effEntry.value : effEntry.usd) : null;

          if (!rawStr) {
            if (effSrc === 'override') {
              if (!tiersPatch[tier]) tiersPatch[tier] = {};
              if (!tiersPatch[tier][pool]) tiersPatch[tier][pool] = {};
              tiersPatch[tier][pool][entryKey] = null;
              hasChanges = true;
            }
            continue;
          }

          const numVal = Number(rawStr);
          if (entryKey === 'ratio7dTo5h') {
            if (!Number.isFinite(numVal) || numVal < 1 || numVal > 20) {
              qp.error = t('quotaEst.priorErrRatio', { tier: tierNames[tier], pool: poolNames[pool] });
              renderSettings();
              return;
            }
          } else {
            if (!Number.isFinite(numVal) || numVal < 1 || numVal > 100000) {
              qp.error = t('quotaEst.priorErrUsd', { tier: tierNames[tier], pool: poolNames[pool], win: entryKey });
              renderSettings();
              return;
            }
          }

          if (effNum === null || Math.abs(numVal - effNum) > 1e-6) {
            if (!tiersPatch[tier]) tiersPatch[tier] = {};
            if (!tiersPatch[tier][pool]) tiersPatch[tier][pool] = {};
            tiersPatch[tier][pool][entryKey] =
              entryKey === 'ratio7dTo5h'
                ? { value: numVal, ...(effEntry?.logSd ? { logSd: effEntry.logSd } : {}) }
                : { usd: numVal, ...(effEntry?.logSd ? { logSd: effEntry.logSd } : {}) };
            hasChanges = true;
          }
        }
      }
    }

    if (!hasChanges) {
      qp.msg = t('quotaEst.priorNoChanges');
      qp.msgTone = 'warn';
      renderSettings();
      return;
    }

    qp.saving = true;
    renderSettings();
    try {
      const next = await postJson('/api/quota/priors/overrides', { tiers: tiersPatch });
      qp.data = next;
      initTierPriorDrafts(next);
      qp.msg = t('quotaEst.priorSavedMsg');
      qp.msgTone = 'ok';
      await refreshQuotaOnly();
    } catch (err) {
      qp.error = err.message;
    } finally {
      qp.saving = false;
      renderSettings();
    }
  }

  async function resetQuotaPriorOverrides() {
    if (isReadOnlyMode()) return;
    const qp = state.quotaPriors;
    if (qp.saving || qp.syncing) return;
    qp.saving = true;
    qp.error = '';
    qp.msg = '';
    qp.msgTone = '';
    renderSettings();
    try {
      const next = await postJson('/api/quota/priors/reset', {});
      qp.data = next;
      initTierPriorDrafts(next);
      qp.msg = t('quotaEst.priorResetMsg');
      qp.msgTone = 'ok';
      await refreshQuotaOnly();
    } catch (err) {
      qp.error = err.message;
    } finally {
      qp.saving = false;
      renderSettings();
    }
  }

  async function syncQuotaPriorsFromGitHub() {
    if (isReadOnlyMode()) return;
    const qp = state.quotaPriors;
    if (qp.saving || qp.syncing) return;
    qp.syncing = true;
    qp.error = '';
    qp.msg = '';
    qp.msgTone = '';
    renderSettings();
    try {
      const res = await postJson('/api/quota/priors/sync', {});
      if (res?.priors) {
        qp.data = res.priors;
        initTierPriorDrafts(res.priors);
      }
      if (res?.ok) {
        qp.msg = t('quotaEst.priorSyncOk', { date: res.priors?.updatedAt || '—' });
        qp.msgTone = 'ok';
        await refreshQuotaOnly();
      } else {
        qp.error = t('quotaEst.priorSyncErr', { msg: res?.error || res?.code || t('common.unknown') });
      }
    } catch (err) {
      qp.error = t('quotaEst.priorSyncErr', { msg: err.message });
    } finally {
      qp.syncing = false;
      renderSettings();
    }
  }

  function editModelPrice(id) {
    const found = state.pricing.data?.models?.find((m) => m.canonicalId === id);
    state.pricing.editingId = id;
    state.pricing.draft = found ? { ...found } : null;
    state.pricing.editingVersion = String(state.pricing.data?.overrideVersions?.[id] || '');
  }

  async function loadPricingList() {
    state.pricing.loading = true;
    state.pricing.error = '';
    renderSettings();
    try {
      state.pricing.data = await getJson('/api/pricing');
    } catch (err) {
      state.pricing.error = err.message;
    } finally {
      state.pricing.loading = false;
      renderSettings();
    }
  }

  async function copyTextWithFallback(text) {
    if (!text) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch (_) {
      return false;
    }
  }

  // Header Controls
  if (dom.refreshSelectWrap) {
    dom.refreshSelectWrap.addEventListener('click', async (e) => {
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      if (action === 'toggle-custom-dd') {
        e.stopPropagation();
        toggleCustomDropdown(actionEl.dataset.dd || '');
        return;
      }
      if (action === 'pick-refresh-sec') {
        e.stopPropagation();
        state.openDropdown = '';
        const val = Number(actionEl.dataset.value);
        state.config.refreshSec = Number.isFinite(val) ? val : 30;
        resetRefreshTimer();
        renderHeader();
        if (state.settingsOpen) renderSettings();
        await saveConfigPatch({ refreshSec: state.config.refreshSec });
      }
    });
  }

  dom.btnRefresh.addEventListener('click', (e) => {
    if (e.shiftKey) {
      window.location.reload();
      return;
    }
    refreshAll(true, { userClickedRefresh: true });
  });
  if (dom.btnThemeToggle) {
    dom.btnThemeToggle.addEventListener('click', () => {
      const cur = state.uiState?.themeMode || 'auto';
      const next = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
      state.uiState = normalizeUiStatePayload({ ...state.uiState, themeMode: next });
      applyThemeMode(next);
      schedulePersistUiState({ themeMode: next });
    });
  }
  if (dom.btnMiniToggle) {
    dom.btnMiniToggle.addEventListener('click', () => {
      toggleMiniMode();
    });
  }
  if (dom.btnPopout) {
    dom.btnPopout.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPopoutModal();
    });
  }
  if (dom.popoutBackdrop) {
    dom.popoutBackdrop.addEventListener('click', closePopoutModal);
  }
  if (dom.popoutModal) {
    dom.popoutModal.addEventListener('click', async (e) => {
      e.stopPropagation();
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;

      if (action === 'close-popout-modal') {
        closePopoutModal();
        return;
      }
      if (action === 'popout-toggle-ssh') {
        state.popout.sshOpen = !state.popout.sshOpen;
        renderPopoutModal();
        return;
      }
      if (action === 'popout-copy-url') {
        const url = actionEl.dataset.url || '';
        const ok = await copyTextWithFallback(url);
        state.popout.copyUrlStatus = ok ? t('common.copied') : t('common.copyFailed');
        renderPopoutModal();
        setTimeout(() => {
          state.popout.copyUrlStatus = '';
          if (state.popout.open) renderPopoutModal();
        }, 1800);
        return;
      }
      if (action === 'popout-copy-ssh') {
        const cmd = actionEl.dataset.cmd || '';
        const ok = await copyTextWithFallback(cmd);
        state.popout.copySshStatus = ok ? t('common.copied') : t('common.copyFailed');
        renderPopoutModal();
        setTimeout(() => {
          state.popout.copySshStatus = '';
          if (state.popout.open) renderPopoutModal();
        }, 1800);
        return;
      }
      if (action === 'popout-quick-start') {
        if (isReadOnlyMode()) return;
        const rawPort = Number(state.popout.portDraft);
        const port = Number.isFinite(rawPort) ? Math.max(1024, Math.min(65535, Math.round(rawPort))) : 19415;
        state.popout.portDraft = String(port);
        await saveCompanionConfig({
          enabled: true,
          port,
          readOnly: Boolean(state.popout.readOnlyDraft),
        });
        return;
      }
      if (action === 'popout-apply-settings') {
        if (isReadOnlyMode()) return;
        const rawPort = Number(state.popout.portDraft);
        const port = Number.isFinite(rawPort) ? Math.max(1024, Math.min(65535, Math.round(rawPort))) : 19415;
        state.popout.portDraft = String(port);
        await saveCompanionConfig({
          port,
          readOnly: Boolean(state.popout.readOnlyDraft),
        });
        return;
      }
    });
    dom.popoutModal.addEventListener('input', (e) => {
      if (e.target.id === 'popout-port-input') {
        state.popout.portDraft = e.target.value;
      }
    });
    dom.popoutModal.addEventListener('change', async (e) => {
      const action = e.target?.dataset?.action;
      if (action === 'popout-toggle-enabled') {
        if (isReadOnlyMode()) return;
        const rawPort = Number(state.popout.portDraft);
        const port = Number.isFinite(rawPort) ? Math.max(1024, Math.min(65535, Math.round(rawPort))) : 19415;
        await saveCompanionConfig({
          enabled: Boolean(e.target.checked),
          port,
          readOnly: Boolean(state.popout.readOnlyDraft),
        });
      } else if (action === 'popout-toggle-ro') {
        if (isReadOnlyMode()) return;
        state.popout.readOnlyDraft = Boolean(e.target.checked);
        if (state.popout.data?.enabled) {
          await saveCompanionConfig({ readOnly: state.popout.readOnlyDraft });
        }
      }
    });
  }
  if (dom.miniShell) {
    dom.miniShell.addEventListener('click', (e) => {
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      if (action === 'reload-page') {
        window.location.reload();
      } else if (action === 'mini-refresh') {
        refreshAll(true, { userClickedRefresh: true });
      } else if (action === 'mini-toggle-customize') {
        state.miniCustomizeOpen = !state.miniCustomizeOpen;
        renderMiniView();
      } else if (action === 'open-popout-modal') {
        openPopoutModal();
      } else if (action === 'mini-toggle-rail') {
        const curRail = Boolean(miniUiRef?.isRailLayout?.());
        toggleMiniMode(curRail ? 'mini' : 'rail');
      } else if (action === 'mini-expand') {
        toggleMiniMode('standard');
      } else if (action === 'mini-set-stats-scope') {
        e.stopPropagation();
        const rawScope = actionEl.dataset.scope;
        const scope = rawScope === 'session' || rawScope === 'today' ? rawScope : '5h';
        schedulePersistUiState({ miniStatsScope: scope });
        renderMiniView();
      } else if (action === 'mini-toggle-theme') {
        e.stopPropagation();
        const cur = state.uiState?.themeMode || 'auto';
        const next = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
        state.uiState = normalizeUiStatePayload({ ...state.uiState, themeMode: next });
        applyThemeMode(next);
        schedulePersistUiState({ themeMode: next });
        renderMiniView();
      } else if (action === 'set-view-mode') {
        e.stopPropagation();
        const rawMode = actionEl.dataset.mode;
        const mode = rawMode === 'rail' ? 'rail' : rawMode === 'mini' ? 'mini' : 'standard';
        toggleMiniMode(mode);
      } else if (action === 'mini-open-account-switch') {
        e.stopPropagation();
        if (typeof toggleAccountSwitchPopover === 'function') {
          toggleAccountSwitchPopover(actionEl);
        } else {
          state.accSwitchOpen = !state.accSwitchOpen;
          renderAccountSwitchPopover();
          positionAccountSwitchPopover();
        }
      } else if (action === 'open-proposal-modal') {
        openProposalModal(actionEl.dataset.mode || '');
      } else if (action === 'notice-undo') {
        const swId = Number(actionEl.dataset.switchId || state.switchProposals?.notice?.switchId || 0);
        if (swId > 0 && !isReadOnlyMode() && !state.noticeBusy) {
          state.noticeBusy = true;
          renderAll();
          postJson('/api/accounts/switch/undo', { switchId: swId })
            .then((res) => {
              state.dismissedNoticeIds.add(swId);
              if (res?.state) updateAccountsState(res.state, { switchScope: 'cli' });
              renderAll();
              return refreshAll(true);
            })
            .catch((err) => {
              state.globalError = err.message;
              renderHeader();
            })
            .finally(() => {
              state.noticeBusy = false;
              renderAll();
            });
        }
      }
    });
    dom.miniShell.addEventListener('change', (e) => {
      const tgt = e.target;
      const action = tgt?.dataset?.action;
      if (!action || isReadOnlyMode()) return;
      if (action === 'mini-toggle-module') {
        const mod = tgt.dataset.miniMod;
        const order = miniUiRef?.MINI_MODULE_ORDER || [
          'accountHeader',
          'liveContextRing',
          'quotaDualBars',
          'recent5hHealth',
          'recent5hUsage',
          'recent5hSpeed',
          'todaySpend',
        ];
        if (!mod || !order.includes(mod)) return;
        const curSet = new Set(Array.isArray(state.uiState.miniModules) ? state.uiState.miniModules : []);
        if (tgt.checked) curSet.add(mod);
        else curSet.delete(mod);
        const nextList = order.filter((id) => curSet.has(id));
        schedulePersistUiState({ miniModules: nextList });
        renderMiniView();
      } else if (action === 'mini-toggle-auto') {
        const checked = Boolean(tgt.checked);
        schedulePersistUiState({ autoMiniEnabled: checked });
        if (!checked) {
          state.narrowForcedStandard = false;
          state.autoCollapsedActive = false;
        }
        evaluateViewportWidth();
        renderAll();
      } else if (action === 'mini-set-auto-px') {
        const n = Number(tgt.value);
        const clamped = Number.isFinite(n) ? Math.max(200, Math.min(480, Math.round(n))) : 310;
        tgt.value = String(clamped);
        schedulePersistUiState({ autoMiniBelowPx: clamped });
        evaluateViewportWidth();
        renderAll();
      } else if (action === 'mini-toggle-auto-expand') {
        const checked = Boolean(tgt.checked);
        schedulePersistUiState({ autoExpandEnabled: checked });
        if (!checked) {
          state.wideAutoExpandedStandard = false;
        }
        evaluateViewportWidth();
        renderAll();
      } else if (action === 'mini-set-expand-px') {
        const n = Number(tgt.value);
        const clamped = Number.isFinite(n) ? Math.max(240, Math.min(800, Math.round(n))) : 320;
        tgt.value = String(clamped);
        schedulePersistUiState({ autoExpandAbovePx: clamped });
        evaluateViewportWidth();
        renderAll();
      } else if (action === 'mini-set-rail-px') {
        const n = Number(tgt.value);
        const clamped = Number.isFinite(n) ? Math.max(140, Math.min(260, Math.round(n))) : 210;
        tgt.value = String(clamped);
        schedulePersistUiState({ autoRailBelowPx: clamped });
        renderAll();
      }
    });
  }

  dom.btnSettings.addEventListener('click', openSettings);
  dom.btnOpenSettingsEmpty.addEventListener('click', openSettings);
  dom.btnCloseSettings.addEventListener('click', closeSettings);
  dom.settingsBackdrop.addEventListener('click', closeSettings);
  dom.sourcesBadge.addEventListener('click', openSettings);

  if (dom.btnAccountFilter) {
    dom.btnAccountFilter.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dismissObsCellPopover();
      dismissQuotaDetailPopover();
      state.update.popoverOpen = false;
      renderUpdateUI();
      if (state.accSwitchOpen) {
        state.accSwitchOpen = false;
        renderAccountSwitchPopover();
      }
      state.accFilterOpen = !state.accFilterOpen;
      renderAccountFilterMenu();
    });
  }

  if (dom.accountFilterMenu) {
    dom.accountFilterMenu.addEventListener('click', async (e) => {
      e.stopPropagation();
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;

      if (action === 'open-settings-from-acc-menu') {
        state.accFilterOpen = false;
        renderAccountFilterMenu();
        openSettings();
        return;
      }

      if (action === 'pick-account-filter') {
        const nextAcc = actionEl.dataset.accountId || 'all';
        state.accFilterOpen = false;
        renderAccountFilterMenu();
        await applyAccountFilter(nextAcc);
      }
    });
  }

  if (dom.accountActiveSummary) {
    dom.accountActiveSummary.addEventListener('click', async (e) => {
      const btn = e.target.closest?.('[data-action="jump-active-account"]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      hideTooltip();
      const targetAcc = btn.dataset.accountId || '';
      if (!targetAcc) return;
      if (state.accFilterOpen) {
        state.accFilterOpen = false;
        renderAccountFilterMenu();
      }
      if (state.accSwitchOpen) {
        state.accSwitchOpen = false;
        renderAccountSwitchPopover();
      }
      await applyAccountFilter(targetAcc);
    });
  }

  if (dom.btnAccountSwitch) {
    dom.btnAccountSwitch.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      dismissObsCellPopover();
      dismissQuotaDetailPopover();
      state.update.popoverOpen = false;
      renderUpdateUI();
      if (state.accFilterOpen) {
        state.accFilterOpen = false;
        renderAccountFilterMenu();
      }
      state.accSwitchOpen = !state.accSwitchOpen;
      if (state.accSwitchOpen) {
        state.accSwitchForm.preview = null;
        state.accSwitchForm.error = '';
        state.accSwitchForm.editingSwitchId = null;
        state.accSwitchForm.detectResult = null;
      }
      renderAccountSwitchPopover();
    });
  }

  function resolveSwitchFormEffectiveMs() {
    const f = state.accSwitchForm;
    if (f.timeMode !== 'custom') return { ok: true, ms: null };
    const ts = Date.parse(f.customAt);
    if (!Number.isFinite(ts) || ts <= 0) return { ok: false, ms: null };
    return { ok: true, ms: ts };
  }

  if (dom.accountSwitchPopover) {
    dom.accountSwitchPopover.addEventListener('click', async (e) => {
      // Prevent detached button clicks after innerHTML re-render from bubbling to document outside-click dismissal.
      e.stopPropagation();
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      const f = state.accSwitchForm;

      if (action === 'close-acc-switch-pop') {
        state.accSwitchOpen = false;
        f.editingSwitchId = null;
        renderAccountSwitchPopover();
        return;
      }

      if (action === 'detect-acc-switch') {
        if (f.detecting || f.submitting) return;
        f.detecting = true;
        f.error = '';
        renderAccountSwitchPopover();
        try {
          const res = await postJson('/api/accounts/detect', { force: true });
          f.detectResult = res;
          if (res.identitySnapshot?.email) {
            state.lastDetectedIdentity = {
              ...res.identitySnapshot,
              capturedAt: res.identitySnapshot.capturedAt || Date.now()
            };
          }
          if (res.state) {
            const actualScope = res?.detection?.switchEntry?.source || null;
            const autoFollowedId = updateAccountsState(res.state, { switchScope: actualScope });
            if (autoFollowedId) {
              void saveConfigPatch({ defaultAccountId: autoFollowedId });
            }
          }
          if (res.proposal !== undefined || res.notice !== undefined) {
            state.switchProposals = {
              ...(state.switchProposals || {}),
              ...(res.proposal !== undefined ? { proposal: res.proposal } : {}),
              ...(res.notice !== undefined ? { notice: res.notice } : {}),
              lastFetchedAt: Date.now()
            };
          }
          const det = res.detection;
          const step1 = det?.step1;
          const step2 = det?.step2;
          const defaultScope = resolveDefaultProposalScope();
          if (step1?.targetAccountId && step1.kind !== 'same_account') {
            f.accountId = step1.targetAccountId;
            f.source = defaultScope;
          }
          if (step2?.tSwitch != null && step1?.kind !== 'same_account') {
            f.timeMode = 'custom';
            f.customAt = toDatetimeLocalValue(step2.tSwitch);
            f.source = defaultScope;
          } else if (step2?.candidates?.[0]?.ts && step1?.kind !== 'same_account' && det?.level !== 'none') {
            f.timeMode = 'custom';
            f.customAt = toDatetimeLocalValue(step2.candidates[0].ts);
            f.source = defaultScope;
          }
          f.preview = null;
          renderSwitchBanners();
          renderAccountBar();
          if (det?.level === 'A') {
            await refreshAll(true);
          }
        } catch (err) {
          f.error = err.message;
        } finally {
          f.detecting = false;
          renderAccountSwitchPopover();
        }
        return;
      }

      if (action === 'apply-detect-time') {
        const ts = Number(actionEl.dataset.ts);
        if (Number.isFinite(ts) && ts > 0) {
          f.timeMode = 'custom';
          f.customAt = toDatetimeLocalValue(ts);
          f.source = 'cli';
          f.preview = null;
          f.error = '';
          renderAccountSwitchPopover();
        }
        return;
      }

      if (action === 'set-acc-sw-target') {
        const accId = actionEl.dataset.accountId || '';
        if (accId) {
          hideTooltip();
          f.accountId = accId;
          f.preview = null;
          f.error = '';
          renderAccountSwitchPopover();
          dom.accountSwitchPopover.querySelector('.acc-switch-target.active')?.focus();
        }
        return;
      }

      if (action === 'set-acc-sw-scope') {
        const sc = actionEl.dataset.scope;
        if (sc === 'all' || sc === 'cli' || sc === 'desktop') {
          f.source = sc;
          f.preview = null;
          f.error = '';
          renderAccountSwitchPopover();
        }
        return;
      }

      if (action === 'set-acc-sw-time') {
        const mode = actionEl.dataset.mode === 'custom' ? 'custom' : 'now';
        f.timeMode = mode;
        if (mode === 'custom' && !f.customAt) {
          f.customAt = toDatetimeLocalValue(Date.now());
        }
        f.preview = null;
        f.error = '';
        renderAccountSwitchPopover();
        return;
      }

      if (action === 'preview-acc-switch') {
        const resolved = resolveSwitchFormEffectiveMs();
        if (!resolved.ok) {
          f.error = t('accounts.errInvalidTime');
          renderAccountSwitchPopover();
          return;
        }
        f.previewing = true;
        f.error = '';
        renderAccountSwitchPopover();
        try {
          f.preview = await postJson('/api/accounts/switch/preview', {
            accountId: f.accountId,
            source: f.source,
            effectiveFromMs: resolved.ms
          });
        } catch (err) {
          f.error = err.message;
        } finally {
          f.previewing = false;
          renderAccountSwitchPopover();
        }
        return;
      }
    });

    dom.accountSwitchPopover.addEventListener('input', (e) => {
      const tgt = e.target;
      const f = state.accSwitchForm;
      if (tgt.id === 'acc-sw-note') f.note = tgt.value;
      else if (tgt.id === 'acc-sw-custom-time') {
        f.customAt = tgt.value;
        f.preview = null;
      }
    });

    dom.accountSwitchPopover.addEventListener('change', (e) => {
      const tgt = e.target;
      const f = state.accSwitchForm;
      if (tgt.id === 'acc-sw-target') {
        f.accountId = tgt.value;
        f.preview = null;
        f.error = '';
      } else if (tgt.id === 'acc-sw-custom-time') {
        f.customAt = tgt.value;
        f.preview = null;
      }
    });

    dom.accountSwitchPopover.addEventListener('submit', async (e) => {
      if (e.target.id !== 'acc-switch-form') return;
      e.preventDefault();
      if (isReadOnlyMode()) return;
      const f = state.accSwitchForm;
      const resolved = resolveSwitchFormEffectiveMs();
      if (!resolved.ok) {
        f.error = t('accounts.errInvalidTime');
        renderAccountSwitchPopover();
        return;
      }
      f.submitting = true;
      f.error = '';
      renderAccountSwitchPopover();
      try {
        let res;
        if (f.editingSwitchId) {
          const editId = f.editingSwitchId;
          res = await postJson('/api/accounts/switch/update', {
            id: editId,
            accountId: f.accountId,
            source: f.source,
            effectiveFromMs: resolved.ms,
            note: f.note.trim()
          });
          state.dismissedNoticeIds.add(editId);
          f.editingSwitchId = null;
        } else {
          res = await postJson('/api/accounts/switch', {
            accountId: f.accountId,
            source: f.source,
            effectiveFromMs: resolved.ms,
            note: f.note.trim()
          });
        }
        let autoFollowedId = null;
        if (res.state) {
          autoFollowedId = updateAccountsState(res.state, { switchScope: f.source });
        }
        f.note = '';
        f.preview = null;
        f.timeMode = 'now';
        f.detectResult = null;
        state.accSwitchOpen = false;
        renderAll();
        if (autoFollowedId) {
          await saveConfigPatch({ defaultAccountId: autoFollowedId });
        }
        await refreshAll(true);
      } catch (err) {
        f.error = err.message;
        renderAccountSwitchPopover();
      } finally {
        f.submitting = false;
      }
    });
  }

  async function dismissPendingProposal(proposalId = '') {
    if (isReadOnlyMode()) return;
    try {
      const targetId = proposalId || state.switchProposals?.proposal?.id || '';
      const res = await postJson(
        '/api/accounts/switch-proposals/dismiss',
        targetId ? { proposalId: targetId } : {}
      );
      if (!targetId || state.switchProposals?.proposal?.id === targetId) {
        state.switchProposals.proposal = null;
      }
      clearStaleProposalAutoQuotaMsg();
      if (res?.state) {
        updateAccountsState(res.state);
      }
      closeProposalModal();
      renderAll();
      await refreshAll(true);
    } catch (err) {
      if (state.proposalModal.open) {
        state.proposalModal.error = err.message;
        renderSwitchProposalModal();
      } else {
        state.globalError = err.message;
        renderHeader();
      }
    }
  }

  if (dom.switchNoticeBanner) {
    dom.switchNoticeBanner.addEventListener('click', async (e) => {
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      e.stopPropagation();
      const action = actionEl.dataset.action;
      const notice = state.switchProposals?.notice;
      if (!notice) return;

      if (action === 'notice-dismiss') {
        state.dismissedNoticeIds.add(notice.switchId);
        if (state.switchProposals && state.switchProposals.notice?.switchId === notice.switchId) {
          state.switchProposals = { ...state.switchProposals, notice: null };
        }
        renderSwitchNoticeBanner();
        if (!isReadOnlyMode()) {
          postJson('/api/accounts/switch-notice/dismiss', { switchId: notice.switchId }).catch(() => {});
        }
        return;
      }

      if (isReadOnlyMode()) return;

      if (action === 'notice-edit-time') {
        const swRow = Array.isArray(state.accountsState?.switches)
          ? state.accountsState.switches.find((s) => s.id === notice.switchId)
          : null;
        const f = state.accSwitchForm;
        f.accountId = notice.toAccountId;
        f.source = swRow?.source || 'cli';
        f.timeMode = 'custom';
        f.customAt = toDatetimeLocalValue(notice.effectiveFromMs || Date.now());
        f.note = swRow?.note || '';
        f.preview = null;
        f.detectResult = null;
        f.editingSwitchId = notice.switchId;
        f.error = '';
        state.accSwitchOpen = true;
        renderAccountSwitchPopover();
        return;
      }

      if (action === 'notice-undo') {
        if (state.noticeBusy) return;
        state.noticeBusy = true;
        renderSwitchNoticeBanner();
        try {
          const res = await postJson('/api/accounts/switch/undo', { switchId: notice.switchId });
          state.dismissedNoticeIds.add(notice.switchId);
          if (state.switchProposals && state.switchProposals.notice?.switchId === notice.switchId) {
            state.switchProposals = { ...state.switchProposals, notice: null };
          }
          if (res?.state) {
            updateAccountsState(res.state, { switchScope: 'cli' });
          }
          renderAll();
          await refreshAll(true);
        } catch (err) {
          state.globalError = err.message;
          renderHeader();
        } finally {
          state.noticeBusy = false;
          renderSwitchNoticeBanner();
        }
        return;
      }

      if (action === 'notice-sync-desktop') {
        if (state.noticeBusy) return;
        state.noticeBusy = true;
        renderSwitchNoticeBanner();
        try {
          const res = await postJson('/api/accounts/switch/sync-desktop', { switchId: notice.switchId });
          state.dismissedNoticeIds.add(notice.switchId);
          if (state.switchProposals && state.switchProposals.notice?.switchId === notice.switchId) {
            state.switchProposals = { ...state.switchProposals, notice: null };
          }
          if (res?.state) {
            updateAccountsState(res.state, { switchScope: 'all' });
          }
          renderAll();
          await refreshAll(true);
        } catch (err) {
          state.globalError = err.message;
          renderHeader();
        } finally {
          state.noticeBusy = false;
          renderSwitchNoticeBanner();
        }
        return;
      }
    });
  }

  if (dom.switchProposalBanner) {
    dom.switchProposalBanner.addEventListener('click', async (e) => {
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;

      if (action === 'preview-open-prop') {
        const mocks = buildPreviewMockProposals();
        const key = actionEl.dataset.previewKey || 'bProposal';
        const picked = mocks[key] || mocks.bProposal;
        state.previewSelectedProposal = picked;
        state.switchProposals = { ...(state.switchProposals || {}), proposal: picked };
        openProposalModal(actionEl.dataset.mode || '');
        return;
      }
      if (isReadOnlyMode()) return;
      if (action === 'open-proposal-modal') {
        openProposalModal(actionEl.dataset.mode || '');
        return;
      }

      if (action === 'dismiss-proposal') {
        const renderedId = actionEl.dataset.proposalId || '';
        const liveProp = state.switchProposals?.proposal || null;
        if (renderedId && (!liveProp || liveProp.id !== renderedId)) {
          renderSwitchBanners();
          return;
        }
        await dismissPendingProposal(renderedId || liveProp?.id || '');
        return;
      }

      if (action === 'confirm-proposal-quick') {
        const renderedId = actionEl.dataset.proposalId || '';
        const renderedObsAt = actionEl.dataset.proposalObservedAt || '';
        const renderedRev = actionEl.dataset.proposalRevision || '';
        const prop = state.switchProposals?.proposal;
        if (state.query.previewBanners) {
          openProposalModal('pick');
          return;
        }
        if (
          (renderedId && (!prop || prop.id !== renderedId)) ||
          (renderedObsAt && String(prop?.observedAt ?? '') !== renderedObsAt) ||
          (renderedRev && String(prop?.revision ?? 1) !== renderedRev)
        ) {
          renderSwitchBanners();
          return;
        }
        if (!prop || !prop.suggestedAccountId) {
          openProposalModal('pick');
          return;
        }
        try {
          const quickScope = resolveDefaultProposalScope();
          const res = await postJson('/api/accounts/switch-proposals/confirm', {
            proposalId: prop.id,
            expectedRevision: prop.revision ?? 1,
            ...(prop.observedAt != null ? { expectedObservedAt: prop.observedAt } : {}),
            accountId: prop.suggestedAccountId,
            effectiveFromMs: prop.candidates?.[0]?.ts ?? Date.now(),
            source: quickScope
          });
          state.switchProposals.proposal = null;
          if (res?.notice) state.switchProposals.notice = res.notice;
          let autoFollowedId = null;
          if (res?.state) {
            autoFollowedId = updateAccountsState(res.state, { switchScope: res?.switchEntry?.source || quickScope });
          }
          applyProposalConfirmQuotaFeedback(res);
          renderAll();
          if (autoFollowedId) {
            await saveConfigPatch({ defaultAccountId: autoFollowedId });
          }
          await refreshAll(true);
        } catch (err) {
          state.globalError = err.message;
          await fetchSwitchProposals();
          renderHeader();
        }
      }
    });
  }

  if (dom.switchProposalBackdrop) {
    dom.switchProposalBackdrop.addEventListener('click', closeProposalModal);
  }

  if (dom.switchProposalModal) {
    dom.switchProposalModal.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (state.openDropdown && !e.target.closest('.req-dd-wrap')) {
        const prevScope = dropdownScopeOf(state.openDropdown);
        state.openDropdown = '';
        if (prevScope && prevScope !== 'modal') rerenderDropdownScope(prevScope);
      }
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      const pm = state.proposalModal;

      if (action === 'toggle-custom-dd') {
        e.stopPropagation();
        toggleCustomDropdown(actionEl.dataset.dd || '');
        return;
      }

      if (action === 'close-proposal-modal') {
        closeProposalModal();
        return;
      }

      if (action === 'set-prop-mode') {
        pm.mode = actionEl.dataset.mode === 'bind' ? 'bind' : 'create';
        if (pm.mode === 'bind') {
          const prop = pm.proposalSnapshot || state.switchProposals?.proposal || null;
          const activeAccounts = getActiveAccountsList();
          const curAcc = activeAccounts.find((a) => a.id === pm.accountId) || null;
          const propEmailNorm = String(prop?.email || '').trim().toLowerCase();
          const curEmailNorm = String(curAcc?.externalEmail || '').trim().toLowerCase();
          if (!curAcc || (propEmailNorm && curEmailNorm && curEmailNorm !== propEmailNorm)) {
            pm.accountId = resolveProposalBindAccountId(prop, activeAccounts);
          }
        }
        pm.error = '';
        renderSwitchProposalModal();
        return;
      }

      if (action === 'set-prop-target') {
        pm.accountId = actionEl.dataset.accountId || pm.accountId;
        pm.error = '';
        renderSwitchProposalModal();
        return;
      }

      if (action === 'set-prop-cand') {
        pm.candKey = actionEl.dataset.key || '0';
        if (pm.candKey === 'custom' && !pm.customAt) {
          pm.customAt = toDatetimeLocalValue(Date.now());
        }
        pm.error = '';
        renderSwitchProposalModal();
        return;
      }

      if (action === 'set-prop-scope') {
        pm.source = actionEl.dataset.scope === 'all' ? 'all' : 'cli';
        renderSwitchProposalModal();
        return;
      }

      if (action === 'pick-prop-create-tier') {
        state.openDropdown = '';
        pm.createTier = actionEl.dataset.value || 'unknown';
        renderSwitchProposalModal();
        return;
      }

      if (action === 'pick-prop-create-color') {
        pm.createColor = safeColor(actionEl.dataset.color);
        renderSwitchProposalModal();
        return;
      }

      if (action === 'reload-stale-proposal') {
        openProposalModal();
        return;
      }

      if (action === 'modal-dismiss-proposal') {
        if (state.query.previewBanners) {
          closeProposalModal();
          return;
        }
        if (pm.staleProposal || (pm.proposalId && state.switchProposals?.proposal?.id !== pm.proposalId)) {
          pm.staleProposal = true;
          pm.error = t('switchProposal.staleProposalError');
          renderSwitchProposalModal();
          return;
        }
        pm.busy = true;
        renderSwitchProposalModal();
        await dismissPendingProposal(pm.proposalId);
        pm.busy = false;
        return;
      }
    });

    dom.switchProposalModal.addEventListener('input', (e) => {
      const tgt = e.target;
      const pm = state.proposalModal;
      if (tgt.id === 'prop-create-name') pm.createName = tgt.value;
      else if (tgt.id === 'prop-create-email') pm.createEmail = tgt.value;
      else if (tgt.id === 'prop-custom-time') pm.customAt = tgt.value;
    });

    dom.switchProposalModal.addEventListener('submit', async (e) => {
      if (e.target.id !== 'switch-proposal-form') return;
      e.preventDefault();
      if (state.query.previewBanners) {
        closeProposalModal();
        return;
      }
      if (isReadOnlyMode()) return;
      const pm = state.proposalModal;
      const lockedId = pm.proposalId;
      const prop = pm.proposalSnapshot;
      const liveProp = state.switchProposals?.proposal || null;
      if (!prop || !lockedId || pm.busy) return;
      if (
        pm.staleProposal ||
        !liveProp ||
        liveProp.id !== lockedId ||
        Number(liveProp.observedAt || 0) !== Number(prop.observedAt || 0) ||
        Number(liveProp.revision || 1) !== Number(prop.revision || 1)
      ) {
        pm.staleProposal = true;
        pm.error = t('switchProposal.staleProposalError');
        renderSwitchProposalModal();
        return;
      }

      let effectiveFromMs = Date.now();
      if (pm.candKey === 'custom') {
        const parsed = Date.parse(pm.customAt);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          pm.error = t('accounts.errInvalidTime');
          renderSwitchProposalModal();
          return;
        }
        effectiveFromMs = Math.round(parsed);
      } else {
        const idx = Number(pm.candKey);
        const cand = Array.isArray(prop.candidates) ? prop.candidates[idx] || prop.candidates[0] : null;
        if (cand?.ts != null) effectiveFromMs = Math.round(Number(cand.ts));
      }

      if (state.query.previewBanners) {
        closeProposalModal();
        return;
      }
      const payload = {
        proposalId: lockedId,
        expectedRevision: prop.revision ?? 1,
        ...(prop.observedAt != null ? { expectedObservedAt: prop.observedAt } : {}),
        effectiveFromMs,
        source: pm.source === 'all' ? 'all' : 'cli'
      };

      if (pm.mode === 'create') {
        const name = String(pm.createName || '').trim();
        if (!name) {
          pm.error = t('accounts.errNameRequired');
          renderSwitchProposalModal();
          return;
        }
        payload.createAccount = {
          name,
          color: pm.createColor,
          externalEmail: String(pm.createEmail || prop.email || '').trim(),
          tier: pm.createTier || 'unknown'
        };
      } else {
        payload.accountId = pm.accountId;
        if (prop.email) payload.bindEmail = prop.email;
      }

      pm.busy = true;
      pm.error = '';
      renderSwitchProposalModal();
      try {
        const res = await postJson('/api/accounts/switch-proposals/confirm', payload);
        state.switchProposals.proposal = null;
        if (res?.notice) state.switchProposals.notice = res.notice;
        let autoFollowedId = null;
        if (res?.state) {
          autoFollowedId = updateAccountsState(res.state, { switchScope: res?.switchEntry?.source || payload.source });
        }
        applyProposalConfirmQuotaFeedback(res);
        closeProposalModal();
        renderAll();
        if (autoFollowedId) {
          await saveConfigPatch({ defaultAccountId: autoFollowedId });
        }
        await refreshAll(true);
      } catch (err) {
        pm.error = err.message;
        if (/newer sample|expired or been superseded/i.test(String(err?.message || ''))) {
          pm.staleProposal = true;
          await fetchSwitchProposals();
        }
        renderSwitchProposalModal();
      } finally {
        pm.busy = false;
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.pinnedHelpEl || !dom.chartTooltip.classList.contains('hidden')) {
        dismissHelpPin();
        return;
      }
      if (state.settingsOpen) closeSettings();
    }
  });

  function normalizeCustomDatetimeInput(raw, isEnd = false) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return s.slice(0, 16);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T${isEnd ? '23:59' : '00:00'}`;
    return s;
  }

  function resolvePrefillCustomRange(prevRangeKey) {
    const now = Date.now();
    let fromMs = now - 7 * 86400 * 1000;
    let toMs = now;
    if (prevRangeKey === '5h') {
      fromMs = now - 5 * 3600 * 1000;
    } else if (prevRangeKey === 'today') {
      const d = new Date(now);
      fromMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
    } else if (prevRangeKey === '30d') {
      fromMs = now - 30 * 86400 * 1000;
    } else if (
      state.analytics?.range?.fromMs > 0 &&
      state.analytics?.range?.toMs > state.analytics.range.fromMs
    ) {
      fromMs = state.analytics.range.fromMs;
      toMs = state.analytics.range.toMs;
    }
    return {
      from: toDatetimeLocalValue(fromMs),
      to: toDatetimeLocalValue(toMs)
    };
  }

  function setWorkspaceFilter(path) {
    state.workspaceFilter = path;
    const rs = state.reqSpeed;
    rs.reqSeq++; // Ignore pending pages even when the next refresh is queued.
    rs.page = 1;
    rs.expandedKey = '';
    rs.data = null;
    rs.error = '';
    rs.loading = false;
    state.selectedDay = null;
    state.obsScatterSliceKey = '';
    renderHeader();
    refreshAll(true);
  }

  dom.workspaceFilter.addEventListener('click', () => setWorkspaceFilter(''));

  // Range Pills
  dom.rangeBar.addEventListener('click', async (e) => {
    const btn = e.target.closest('.range-pill');
    if (!btn) return;
    const r = btn.dataset.range;
    if (!r) return;
    const prevRange = state.rangeKey;
    state.userChangedRange = true;
    state.rangeKey = r;
    state.obsScatterSliceKey = '';
    state.reqSpeed.model = 'all';
    state.reqSpeed.page = 1;
    state.reqSpeed.expandedKey = '';
    if (r === 'custom') {
      const prefill = resolvePrefillCustomRange(prevRange);
      state.customFrom = normalizeCustomDatetimeInput(state.customFrom, false) || prefill.from;
      state.customTo = normalizeCustomDatetimeInput(state.customTo, true) || prefill.to;
      dom.customFrom.value = state.customFrom;
      dom.customTo.value = state.customTo;
      renderHeader();
      return;
    }
    renderHeader();
    if (state.uiState) state.uiState.analyticsRange = r;
    // Single-path write: server mirrors defaultRange -> ui_state.analyticsRange atomically.
    await saveConfigPatch({ defaultRange: r });
    refreshAll(true);
  });

  dom.btnApplyCustom.addEventListener('click', () => {
    let fromVal = normalizeCustomDatetimeInput(dom.customFrom.value, false);
    let toVal = normalizeCustomDatetimeInput(dom.customTo.value, true);
    if (fromVal && toVal && fromVal > toVal) {
      [fromVal, toVal] = [toVal, fromVal];
      dom.customFrom.value = fromVal;
      dom.customTo.value = toVal;
    }
    state.customFrom = fromVal;
    state.customTo = toVal;
    state.obsScatterSliceKey = '';
    state.reqSpeed.model = 'all';
    state.reqSpeed.page = 1;
    state.reqSpeed.expandedKey = '';
    if (state.customFrom && state.customTo) refreshAll(true);
  });

  // Modules Grid Click Delegation
  dom.modulesGrid.addEventListener('click', async (e) => {
    if (e.target.closest('.help-tip')) return;
    if (state.openDropdown && !e.target.closest('.req-dd-wrap')) {
      const prevScope = dropdownScopeOf(state.openDropdown);
      state.openDropdown = '';
      if (prevScope && prevScope !== 'grid') rerenderDropdownScope(prevScope);
    }
    const stopEl = e.target.closest('[data-stop-card]');
    const actionEl = e.target.closest('[data-action]');

    if (actionEl) {
      const action = actionEl.dataset.action;

      if (action === 'toggle-card') {
        if (stopEl) return;
        const mod = actionEl.dataset.module;
        const next = !isCardExpandedForView(mod);
        if (!next && mod === 'quota-budget') closeQuotaDetails();
        if (state.query.expandAll || state.query.expandSet) {
          state.localExpandedOverrides.set(mod, next);
          renderGrid();
          if (mod === 'request-speed' && next && state.reqSpeed.tab === 'requests') {
            fetchRequestsPage();
          }
          return;
        }
        state.config.expanded[mod] = next;
        if (state.uiState) {
          state.uiState.collapsedSections = {
            ...(state.uiState.collapsedSections || {}),
            [mod]: !next,
          };
        }
        renderGrid();
        if (mod === 'request-speed' && next && state.reqSpeed.tab === 'requests') {
          fetchRequestsPage();
        }
        // Single-path write: server mirrors expanded -> ui_state.collapsedSections atomically.
        await saveConfigPatch({ expanded: { [mod]: next } });
        return;
      }

      if (action === 'set-req-tab') {
        e.stopPropagation();
        const tab = actionEl.dataset.tab === 'speed' ? 'speed' : 'requests';
        state.reqSpeed.tab = tab;
        schedulePersistUiState({ activeTab: tab });
        renderGrid();
        if (tab === 'requests') {
          await fetchRequestsPage();
        }
        return;
      }

      if (action === 'set-tps-agg') {
        e.stopPropagation();
        const mode = actionEl.dataset.mode === 'p50' ? 'p50' : 'weighted';
        state.config.tpsAggMode = mode;
        renderGrid();
        if (state.settingsOpen) renderSettings();
        await saveConfigPatch({ tpsAggMode: mode });
        return;
      }

      if (action === 'req-filter-source') {
        e.stopPropagation();
        const src = actionEl.dataset.src || 'all';
        if (src === 'all' || src === 'cli' || src === 'desktop') {
          state.reqSpeed.sourceFilter = src;
          state.reqSpeed.page = 1;
          await fetchRequestsPage();
        }
        return;
      }

      if (action === 'req-toggle-flag') {
        e.stopPropagation();
        const fl = actionEl.dataset.flag;
        if (fl === 'cold' || fl === 'slow') {
          state.reqSpeed.flag = state.reqSpeed.flag === fl ? 'all' : fl;
          state.reqSpeed.page = 1;
          await fetchRequestsPage();
        }
        return;
      }

      if (action === 'req-toggle-dir') {
        e.stopPropagation();
        state.reqSpeed.dir = state.reqSpeed.dir === 'asc' ? 'desc' : 'asc';
        state.reqSpeed.page = 1;
        await fetchRequestsPage();
        return;
      }

      if (action === 'toggle-req-detail') {
        e.stopPropagation();
        const key = actionEl.dataset.key || '';
        state.reqSpeed.expandedKey = state.reqSpeed.expandedKey === key ? '' : key;
        renderGrid();
        return;
      }

      if (action === 'req-page-nav') {
        e.stopPropagation();
        const nextPage = Number(actionEl.dataset.page);
        if (Number.isFinite(nextPage) && nextPage >= 1) {
          state.reqSpeed.page = nextPage;
          state.reqSpeed.expandedKey = '';
          await fetchRequestsPage();
        }
        return;
      }

      if (action === 'set-req-period-gran') {
        e.stopPropagation();
        const g = actionEl.dataset.gran;
        if (['1h', '5h', '1d', '7d'].includes(g)) {
          state.reqSpeed.periodGran = g;
          renderGrid();
        }
        return;
      }

      if (action === 'toggle-custom-dd' || action === 'toggle-req-dd') {
        e.stopPropagation();
        toggleCustomDropdown(actionEl.dataset.dd || '');
        return;
      }

      if (action === 'pick-req-model') {
        e.stopPropagation();
        state.openDropdown = '';
        state.reqSpeed.model = actionEl.dataset.value || 'all';
        state.reqSpeed.page = 1;
        state.reqSpeed.expandedKey = '';
        renderGrid();
        await fetchRequestsPage();
        return;
      }

      if (action === 'pick-req-sort') {
        e.stopPropagation();
        state.openDropdown = '';
        state.reqSpeed.sort = actionEl.dataset.value || 'time';
        state.reqSpeed.page = 1;
        renderGrid();
        await fetchRequestsPage();
        return;
      }

      if (action === 'pick-req-page-size') {
        e.stopPropagation();
        state.openDropdown = '';
        const sz = Number(actionEl.dataset.value);
        if (Number.isFinite(sz) && sz >= 10 && sz <= 100) {
          state.reqSpeed.pageSize = sz;
          state.reqSpeed.page = 1;
          renderGrid();
          await fetchRequestsPage();
        }
        return;
      }

      if (action === 'pick-session') {
        e.stopPropagation();
        state.openDropdown = '';
        state.selectedConversationId = actionEl.dataset.value || '';
        state.sessionAccMenuOpen = false;
        state.sessionSwitchPreview = null;
        state.sessionAccError = '';
        renderGrid();
        await refreshAll(true);
        return;
      }

      if (action === 'pick-session-acc-target') {
        e.stopPropagation();
        state.openDropdown = '';
        state.sessionAccTargetId = actionEl.dataset.value || '__auto__';
        renderGrid();
        return;
      }

      if (action === 'pick-session-sw-target') {
        e.stopPropagation();
        state.openDropdown = '';
        state.sessionSwitchTargetId = actionEl.dataset.value || '';
        state.sessionSwitchPreview = null;
        renderGrid();
        return;
      }

      if (action === 'pick-obs-model') {
        e.stopPropagation();
        state.openDropdown = '';
        state.obsModelFilter = actionEl.dataset.value || 'all';
        state.obsSelectedSliceKey = '';
        state.obsCompareKeys = [];
        state.obsScatterSliceKey = '';
        renderGrid();
        return;
      }

      if (action === 'pick-pool-anchor') {
        e.stopPropagation();
        state.openDropdown = '';
        const pool = actionEl.dataset.pool;
        const modelId = actionEl.dataset.value;
        if (!pool || !modelId) {
          renderGrid();
          return;
        }
        const key =
          isMultiAccountActive() && state.accountId && state.accountId !== 'all'
            ? `${state.accountId}:${pool}`
            : pool;
        const nextAnchors = { ...(state.config.quotaAnchorsByPool || {}), [key]: modelId };
        state.config.quotaAnchorsByPool = nextAnchors;
        renderGrid();
        await saveConfigPatch({ quotaAnchorsByPool: nextAnchors });
        await refreshQuotaOnly();
        return;
      }

      if (action === 'toggle-ctx-cat') {
        const key = actionEl.dataset.cat;
        if (state.ctxOpenCategories.has(key)) state.ctxOpenCategories.delete(key);
        else state.ctxOpenCategories.add(key);
        renderGrid();
        return;
      }

      if (action === 'toggle-session-acc-menu') {
        e.stopPropagation();
        if (isReadOnlyMode()) return;
        state.sessionAccMenuOpen = !state.sessionAccMenuOpen;
        state.sessionAccError = '';
        state.sessionSwitchPreview = null;
        if (state.sessionAccMenuOpen && state.session?.found) {
          state.sessionAccTargetId = state.session.hasAccountOverride
            ? state.session.accountId || '__auto__'
            : '__auto__';
          const activeAccounts = state.accountsState?.activeAccounts || [];
          const alt = activeAccounts.find((a) => a.id !== state.session.accountId) || activeAccounts[0];
          state.sessionSwitchTargetId = alt ? alt.id : 'default';
        }
        renderGrid();
        return;
      }

      if (action === 'apply-session-acc-override') {
        e.stopPropagation();
        if (isReadOnlyMode()) return;
        const convId = actionEl.dataset.convId || '';
        if (!convId) return;
        const target = state.sessionAccTargetId;
        state.sessionAccSaving = true;
        state.sessionAccError = '';
        renderGrid();
        try {
          const res = await postJson('/api/accounts/conversation-override', {
            conversationId: convId,
            accountId: !target || target === '__auto__' ? null : target
          });
          if (res.state) {
            state.accountsState = res.state;
            reconcileSelectedAccount();
          }
          state.sessionAccMenuOpen = false;
          state.sessionSwitchPreview = null;
          await refreshAll(true);
        } catch (err) {
          state.sessionAccError = err.message;
        } finally {
          state.sessionAccSaving = false;
          renderGrid();
        }
        return;
      }

      if (action === 'preview-session-switch') {
        e.stopPropagation();
        const firstMs = Number(actionEl.dataset.firstMs);
        const src = actionEl.dataset.source === 'desktop' ? 'desktop' : 'cli';
        const targetAcc = state.sessionSwitchTargetId || getDefaultQuotaFormAccountId();
        if (!Number.isFinite(firstMs) || firstMs <= 0) return;
        state.sessionAccSaving = true;
        state.sessionAccError = '';
        renderGrid();
        try {
          state.sessionSwitchPreview = await postJson('/api/accounts/switch/preview', {
            accountId: targetAcc,
            source: src,
            effectiveFromMs: firstMs
          });
        } catch (err) {
          state.sessionAccError = err.message;
        } finally {
          state.sessionAccSaving = false;
          renderGrid();
        }
        return;
      }

      if (action === 'apply-session-switch') {
        e.stopPropagation();
        if (isReadOnlyMode()) return;
        const firstMs = Number(actionEl.dataset.firstMs);
        const src = actionEl.dataset.source === 'desktop' ? 'desktop' : 'cli';
        const targetAcc = state.sessionSwitchTargetId || getDefaultQuotaFormAccountId();
        if (!Number.isFinite(firstMs) || firstMs <= 0) return;
        state.sessionAccSaving = true;
        state.sessionAccError = '';
        renderGrid();
        try {
          const res = await postJson('/api/accounts/switch', {
            accountId: targetAcc,
            source: src,
            effectiveFromMs: firstMs
          });
          let autoFollowedId = null;
          if (res.state) {
            autoFollowedId = updateAccountsState(res.state, { switchScope: src });
          }
          state.sessionAccMenuOpen = false;
          state.sessionSwitchPreview = null;
          if (autoFollowedId) {
            await saveConfigPatch({ defaultAccountId: autoFollowedId });
          }
          await refreshAll(true);
        } catch (err) {
          state.sessionAccError = err.message;
        } finally {
          state.sessionAccSaving = false;
          renderGrid();
        }
        return;
      }

      if (action === 'select-account') {
        e.stopPropagation();
        hideTooltip();
        const accId = actionEl.dataset.accountId || 'all';
        await applyAccountFilter(accId);
        return;
      }

      if (action === 'dismiss-quota-near-warn') {
        e.stopPropagation();
        state.quotaNearSwitchWarn = null;
        renderGrid();
        return;
      }

      if (action === 'open-settings-auto-quota') {
        e.stopPropagation();
        openSettings();
        requestAnimationFrame(() => {
          const sec = document.getElementById('set-section-auto-quota');
          if (sec && typeof sec.scrollIntoView === 'function') {
            sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        });
        return;
      }

      if (action === 'sync-auto-quota-now') {
        e.stopPropagation();
        await triggerAutoQuotaSync();
        return;
      }

      if (action === 'set-io-scope') {
        e.stopPropagation();
        const sc = actionEl.dataset.scope;
        if (sc && sc !== state.ioScope) {
          state.ioScope = sc;
          renderHeader();
          renderGrid();
          refreshAll(true);
        }
        return;
      }

      if (action === 'open-model-pricing') {
        e.stopPropagation();
        if (isReadOnlyMode()) return;
        const id = actionEl.dataset.id;
        setSettingsSectionCollapsed('settings:pricing', false);
        state.pricing.expanded = true;
        openSettings();
        if (!state.pricing.data?.models?.some((m) => m.canonicalId === id)) await loadPricingList();
        if (!state.settingsOpen || state.pricing.error) return;
        editModelPrice(id);
        renderSettings();
        const editor = dom.settingsBody.querySelector('.pricing-editor');
        editor?.scrollIntoView({ block: 'center' });
        editor?.querySelector('input')?.focus({ preventScroll: true });
        return;
      }

      if (action === 'set-model-view') {
        state.modelView = actionEl.dataset.view;
        renderGrid();
        return;
      }

      if (action === 'set-model-sort') {
        state.modelSort = actionEl.dataset.sort;
        renderGrid();
        return;
      }

      if (action === 'set-workspace-sort') {
        state.workspaceSort = actionEl.dataset.sort;
        renderGrid();
        return;
      }

      if (action === 'toggle-workspace') {
        const path = actionEl.dataset.workspace;
        if (path && path !== '(unknown)') setWorkspaceFilter(path === state.workspaceFilter ? '' : path);
        return;
      }

      if (action === 'set-cal-metric') {
        e.stopPropagation();
        const m = actionEl.dataset.metric;
        if (['cost', 'tokens', 'turns'].includes(m)) {
          state.calMetric = m;
          renderGrid();
        }
        return;
      }

      if (action === 'set-cal-scope') {
        e.stopPropagation();
        const sc = actionEl.dataset.scope;
        if (['today', 'week', '30d', 'all'].includes(sc)) {
          state.calScope = sc;
          renderGrid();
        }
        return;
      }

      if (action === 'select-day') {
        const date = actionEl.dataset.date;
        if (!date) return;
        state.selectedDay = { date, loading: true, error: '', data: null };
        renderGrid();
        try {
          const srcs = encodeURIComponent(getActiveSourcesList().join(','));
          const accParam = encodeURIComponent(state.accountId || 'all');
          const data = await getJson(`/api/day?date=${encodeURIComponent(date)}&sources=${srcs}&account=${accParam}`);
          if (state.selectedDay && state.selectedDay.date === date) {
            state.selectedDay = { date, loading: false, error: '', data };
            renderGrid();
          }
        } catch (err) {
          if (state.selectedDay && state.selectedDay.date === date) {
            state.selectedDay = { date, loading: false, error: err.message, data: null };
            renderGrid();
          }
        }
        return;
      }

      if (action === 'close-day') {
        state.selectedDay = null;
        renderGrid();
        return;
      }

      if (action === 'toggle-obs-metric-menu') {
        e.stopPropagation();
        if (!state.obsMetricMenuOpen) {
          dismissObsCellPopover();
          state.obsGapMenuOpen = false;
        }
        state.obsMetricMenuOpen = !state.obsMetricMenuOpen;
        renderGrid();
        return;
      }

      if (action === 'toggle-obs-gap-menu') {
        e.stopPropagation();
        if (!state.obsGapMenuOpen) {
          dismissObsCellPopover();
          state.obsMetricMenuOpen = false;
          state.obsGapError = '';
        }
        state.obsGapMenuOpen = !state.obsGapMenuOpen;
        renderGrid();
        return;
      }

      if (action === 'toggle-obs-gap-preset') {
        e.stopPropagation();
        const sec = Math.round(Number(actionEl.dataset.sec));
        if (!Number.isFinite(sec) || sec < 1) return;
        const cur = sanitizeObsGapBreakpoints(state.config.obsGapBreakpointsSec);
        state.obsGapError = '';
        let next;
        if (cur.includes(sec)) {
          if (cur.length <= 1) {
            state.obsGapError = t('obs.gapErrMinOne');
            renderGrid();
            return;
          }
          next = cur.filter((x) => x !== sec);
        } else {
          if (cur.length >= 12) {
            state.obsGapError = t('obs.gapErrMax');
            renderGrid();
            return;
          }
          next = sanitizeObsGapBreakpoints([...cur, sec]);
        }
        state.config.obsGapBreakpointsSec = next;
        renderGrid();
        await saveConfigPatch({ obsGapBreakpointsSec: next });
        await refreshAll(true);
        return;
      }

      if (action === 'add-obs-gap-custom') {
        e.stopPropagation();
        const sec = parseGapDurationInput(state.obsGapDraft);
        if (!sec) {
          state.obsGapError = t('obs.gapErrInvalid');
          renderGrid();
          return;
        }
        const cur = sanitizeObsGapBreakpoints(state.config.obsGapBreakpointsSec);
        if (!cur.includes(sec) && cur.length >= 12) {
          state.obsGapError = t('obs.gapErrMax');
          renderGrid();
          return;
        }
        state.obsGapError = '';
        state.obsGapDraft = '';
        const next = sanitizeObsGapBreakpoints([...cur, sec]);
        state.config.obsGapBreakpointsSec = next;
        renderGrid();
        await saveConfigPatch({ obsGapBreakpointsSec: next });
        await refreshAll(true);
        return;
      }

      if (action === 'remove-obs-gap-custom') {
        e.stopPropagation();
        const sec = Math.round(Number(actionEl.dataset.sec));
        const cur = sanitizeObsGapBreakpoints(state.config.obsGapBreakpointsSec);
        if (cur.length <= 1) {
          state.obsGapError = t('obs.gapErrMinOne');
          renderGrid();
          return;
        }
        state.obsGapError = '';
        const next = cur.filter((x) => x !== sec);
        state.config.obsGapBreakpointsSec = next;
        renderGrid();
        await saveConfigPatch({ obsGapBreakpointsSec: next });
        await refreshAll(true);
        return;
      }

      if (action === 'reset-obs-gaps') {
        e.stopPropagation();
        state.obsGapError = '';
        state.obsGapDraft = '';
        const next = [...DEFAULT_OBS_GAP_BREAKPOINTS];
        state.config.obsGapBreakpointsSec = next;
        renderGrid();
        await saveConfigPatch({ obsGapBreakpointsSec: next });
        await refreshAll(true);
        return;
      }

      if (action === 'set-obs-primary') {
        e.stopPropagation();
        const metric = actionEl.dataset.metric;
        if (!OBS_MATRIX_METRIC_IDS.includes(metric)) return;
        const { primary: prevPrimary, subs: prevSubs } = getObsMatrixPrefs();
        if (metric === prevPrimary) return;
        const nextSubSet = new Set(prevSubs.filter((id) => id !== metric));
        nextSubSet.add(prevPrimary);
        const nextSubs = OBS_MATRIX_METRIC_IDS.filter((id) => nextSubSet.has(id));
        state.config.obsMatrixPrimary = metric;
        state.config.obsMatrixSubMetrics = nextSubs;
        renderGrid();
        await saveConfigPatch({
          obsMatrixPrimary: metric,
          obsMatrixSubMetrics: nextSubs
        });
        return;
      }

      if (action === 'toggle-obs-sub') {
        e.stopPropagation();
        const metric = actionEl.dataset.metric;
        if (!OBS_MATRIX_METRIC_IDS.includes(metric)) return;
        const { primary, subs } = getObsMatrixPrefs();
        if (metric === primary) return;
        const nextSubSet = new Set(subs);
        if (nextSubSet.has(metric)) {
          nextSubSet.delete(metric);
        } else {
          nextSubSet.add(metric);
        }
        const nextSubs = OBS_MATRIX_METRIC_IDS.filter((id) => nextSubSet.has(id));
        state.config.obsMatrixSubMetrics = nextSubs;
        renderGrid();
        await saveConfigPatch({ obsMatrixSubMetrics: nextSubs });
        return;
      }

      if (action === 'reset-obs-metrics') {
        e.stopPropagation();
        const nextPrimary = DEFAULT_CONFIG.obsMatrixPrimary;
        const nextSubs = [...DEFAULT_CONFIG.obsMatrixSubMetrics];
        state.config.obsMatrixPrimary = nextPrimary;
        state.config.obsMatrixSubMetrics = nextSubs;
        renderGrid();
        await saveConfigPatch({
          obsMatrixPrimary: nextPrimary,
          obsMatrixSubMetrics: nextSubs
        });
        return;
      }

      if (action === 'set-obs-scatter-gran') {
        e.stopPropagation();
        const g = actionEl.dataset.gran;
        if (!['all', '1h', '5h', '1d'].includes(g)) return;
        state.obsScatterGran = g;
        state.obsScatterSliceKey = '';
        renderGrid();
        return;
      }

      if (action === 'step-obs-scatter') {
        e.stopPropagation();
        const dir = Number(actionEl.dataset.dir) < 0 ? -1 : 1;
        const co = state.analytics?.cacheObservatory;
        const gran = ['1h', '5h', '1d'].includes(state.obsScatterGran) ? state.obsScatterGran : 'all';
        if (!co || gran === 'all') return;
        const activeFilter = getActiveObsModelFilter(co);
        const scatterAll = Array.isArray(co.scatterPoints) ? co.scatterPoints : [];
        const filteredPts = scatterAll.filter(
          (pt) =>
            pt &&
            pt.idleGapMs != null &&
            Number.isFinite(Number(pt.idleGapMs)) &&
            (activeFilter === 'all' || pt.modelId === activeFilter)
        );
        const { slices, curIdx } = resolveObsScatterSlices(co, filteredPts, gran, activeFilter);
        if (slices.length === 0) return;
        const nextIdx = clamp(curIdx + dir, 0, slices.length - 1);
        if (nextIdx !== curIdx) {
          state.obsScatterSliceKey = slices[nextIdx].slice.key;
          renderGrid();
        }
        return;
      }

      if (action === 'select-obs-scatter-slice') {
        e.stopPropagation();
        const key = actionEl.dataset.sliceKey || '';
        if (key) {
          state.obsScatterSliceKey = key;
          renderGrid();
        }
        return;
      }

      if (action === 'toggle-obs-scatter-compare') {
        e.stopPropagation();
        state.obsScatterComparePrev = !state.obsScatterComparePrev;
        renderGrid();
        return;
      }

      if (action === 'set-obs-view') {
        e.stopPropagation();
        const v = actionEl.dataset.view;
        if (v !== 'matrix' && v !== 'timeline' && v !== 'compare') return;
        state.obsView = v;
        schedulePersistUiState({ activeTab: v });
        if (v !== 'matrix') {
          state.obsMetricMenuOpen = false;
          state.obsGapMenuOpen = false;
          dismissObsCellPopover();
        }
        renderGrid();
        return;
      }

      if (action === 'set-obs-time-gran') {
        e.stopPropagation();
        const g = actionEl.dataset.gran;
        if (!['1h', '5h', '1d', '7d'].includes(g)) return;
        state.obsTimeGran = g;
        state.obsSelectedSliceKey = '';
        state.obsCompareKeys = [];
        renderGrid();
        return;
      }

      if (action === 'set-obs-time-zone') {
        e.stopPropagation();
        state.obsTimeZone = actionEl.dataset.zone === 'all' ? 'all' : 'active';
        renderGrid();
        return;
      }

      if (action === 'set-obs-time-mode') {
        e.stopPropagation();
        state.obsTimeMode = actionEl.dataset.mode === 'heatmap' ? 'heatmap' : 'chart';
        renderGrid();
        return;
      }

      if (action === 'select-obs-slice') {
        const key = actionEl.dataset.sliceKey || '';
        if (key) {
          state.obsSelectedSliceKey = key;
          renderGrid();
        }
        return;
      }

      if (action === 'obs-jump-range') {
        e.stopPropagation();
        const r = actionEl.dataset.range;
        if (!r || !['5h', 'today', '7d', '30d', 'all'].includes(r)) return;
        state.userChangedRange = true;
        state.rangeKey = r;
        state.obsTimeGran = 'auto';
        state.obsSelectedSliceKey = '';
        state.obsCompareKeys = [];
        state.obsScatterSliceKey = '';
        renderHeader();
        refreshAll(true);
        return;
      }

      if (action === 'set-obs-compare-preset') {
        e.stopPropagation();
        const p = actionEl.dataset.preset;
        if (!['latest_prev', 'latest_prior3', 'recent3', 'custom'].includes(p)) return;
        if (p === 'custom' && (!state.obsCompareKeys || state.obsCompareKeys.length < 2)) {
          const co = state.analytics?.cacheObservatory;
          const gran = resolveObsGranularity(co, ['5h', '1d', '7d']);
          const activeFilter = getActiveObsModelFilter(co);
          const raw = Array.isArray(co?.timeSeries?.granularities?.[gran])
            ? co.timeSeries.granularities[gran]
            : [];
          const filt = raw.filter((sl) => {
            const st = getObsSliceStats(sl, activeFilter);
            return st && num(st.turns) > 0;
          });
          state.obsCompareKeys = filt.slice(-2).map((sl) => sl.key);
        }
        state.obsComparePreset = p;
        renderGrid();
        return;
      }

      if (action === 'set-obs-compare-metric') {
        e.stopPropagation();
        state.obsCompareMetric =
          actionEl.dataset.metric === 'weightedHitRatio' ? 'weightedHitRatio' : 'hitRate';
        renderGrid();
        return;
      }

      if (action === 'toggle-obs-compare-key') {
        e.stopPropagation();
        const key = actionEl.dataset.sliceKey || '';
        if (!key) return;
        const co = state.analytics?.cacheObservatory;
        const gran = resolveObsGranularity(co, ['5h', '1d', '7d']);
        const activeFilter = getActiveObsModelFilter(co);
        const raw = Array.isArray(co?.timeSeries?.granularities?.[gran])
          ? co.timeSeries.granularities[gran]
          : [];
        const orderedValid = raw
          .filter((sl) => {
            const st = getObsSliceStats(sl, activeFilter);
            return st && num(st.turns) > 0;
          })
          .map((sl) => sl.key);
        const validSet = new Set(orderedValid);
        const orderIndex = new Map(orderedValid.map((k, idx) => [k, idx]));
        let next = (state.obsCompareKeys || []).filter((k) => validSet.has(k));
        if (next.length < 2) {
          next = orderedValid.slice(-2);
        }
        if (next.includes(key)) {
          if (next.length > 2) {
            next = next.filter((k) => k !== key);
          }
        } else {
          next = [...next, key].sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
          if (next.length > 4) next = next.slice(next.length - 4);
        }
        state.obsComparePreset = 'custom';
        state.obsCompareKeys = next;
        renderGrid();
        return;
      }

      if (action === 'copy-obs-compare') {
        const co = state.analytics?.cacheObservatory;
        if (!co) return;
        const activeBps = sanitizeObsGapBreakpoints(
          Array.isArray(co.gapBreakpointsSec) && co.gapBreakpointsSec.length
            ? co.gapBreakpointsSec
            : state.config.obsGapBreakpointsSec
        );
        const buckets = Array.isArray(co.gapBuckets) && co.gapBuckets.length
          ? co.gapBuckets
          : buildGapPreviewLabels(activeBps);
        const gran = resolveObsGranularity(co, ['5h', '1d', '7d']);
        const matrix = Array.isArray(co.matrix) ? co.matrix : [];
        const activeFilter = getActiveObsModelFilter(co);
        const metric = state.obsCompareMetric === 'weightedHitRatio' ? 'weightedHitRatio' : 'hitRate';
        const { periods } = resolveObsComparePeriods(co, gran, activeFilter, buckets);
        const modelLabel =
          activeFilter === 'all'
            ? 'All Models'
            : matrix.find((m) => m.canonicalId === activeFilter)?.displayName || activeFilter;
        const md = buildObsCompareMarkdown(periods, buckets, modelLabel, metric);
        const ok = await copyTextWithFallback(md);
        state.obsCompareCopyStatus = ok ? 'copied' : 'failed';
        if (state.obsCompareCopyTimer) clearTimeout(state.obsCompareCopyTimer);
        renderGrid();
        state.obsCompareCopyTimer = setTimeout(() => {
          state.obsCompareCopyStatus = '';
          renderGrid();
        }, 2000);
        return;
      }

      if (action === 'set-obs-filter') {
        state.obsModelFilter = actionEl.dataset.model || 'all';
        state.obsSelectedSliceKey = '';
        state.obsCompareKeys = [];
        state.obsScatterSliceKey = '';
        renderGrid();
        return;
      }

      if (action === 'toggle-obs-anomalies') {
        state.obsAnomaliesOpen = !state.obsAnomaliesOpen;
        renderGrid();
        return;
      }

      if (action === 'toggle-obs-wasted-sessions') {
        state.obsWastedSessionsOpen = !state.obsWastedSessionsOpen;
        renderGrid();
        return;
      }

      if (action === 'inspect-session') {
        e.stopPropagation();
        const cid = String(actionEl.dataset.convId || '').trim();
        if (!cid) return;
        state.selectedConversationId = cid;
        state.sessionAccMenuOpen = false;
        state.sessionSwitchPreview = null;
        state.sessionAccError = '';
        const usesLocalExpand = Boolean(state.query.expandAll || state.query.expandSet);
        for (const modId of ['live-context', 'cache-diagnostics']) {
          if (isModuleActiveForView(modId)) {
            if (usesLocalExpand) state.localExpandedOverrides.set(modId, true);
            else state.config.expanded[modId] = true;
          }
        }
        renderGrid();
        await refreshAll(true);
        const targetCard = dom.modulesGrid.querySelector('[data-module="live-context"], [data-module="cache-diagnostics"]');
        if (targetCard) {
          targetCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        return;
      }

      if (action === 'clear-pinned-session') {
        e.stopPropagation();
        state.selectedConversationId = '';
        state.sessionAccMenuOpen = false;
        state.sessionSwitchPreview = null;
        state.sessionAccError = '';
        renderGrid();
        await refreshAll(true);
        return;
      }

      if (action === 'copy-obs-issue') {
        const md = state.analytics?.cacheObservatory?.issueMarkdown || '';
        const ok = await copyTextWithFallback(md);
        state.obsCopyStatus = ok ? 'copied' : 'failed';
        if (state.obsCopyTimer) clearTimeout(state.obsCopyTimer);
        renderGrid();
        state.obsCopyTimer = setTimeout(() => {
          state.obsCopyStatus = '';
          renderGrid();
        }, 2000);
        return;
      }

      if (action === 'set-quota-mode') {
        e.stopPropagation();
        const mode = actionEl.dataset.mode === 'used' ? 'used' : 'remaining';
        state.config.quotaDisplayMode = mode;
        renderGrid();
        await saveConfigPatch({ quotaDisplayMode: mode });
        return;
      }

      if (action === 'set-quota-est-mode') {
        e.stopPropagation();
        const mode = actionEl.dataset.mode === 'hierarchical' ? 'hierarchical' : 'legacy';
        await updateQuotaEstimationSettings({ mode });
        return;
      }

      if (action === 'open-settings-quota-est') {
        e.stopPropagation();
        openSettings();
        requestAnimationFrame(() => {
          const sec = document.getElementById('set-section-quota-estimation');
          if (sec && typeof sec.scrollIntoView === 'function') {
            sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        });
        return;
      }

      if (action === 'set-qa-offset') {
        const off = actionEl.dataset.offset;
        state.quotaForm.captureOffsetMin = off === 'custom' ? 'custom' : Number(off);
        if (off === 'custom' && !state.quotaForm.customCaptureAt) {
          const now = new Date();
          now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
          state.quotaForm.customCaptureAt = now.toISOString().slice(0, 16);
        }
        renderGrid();
        return;
      }

      if (action === 'toggle-quota-form') {
        e.stopPropagation();
        const open = actionEl.dataset.open === '1';
        state.quotaFormOpen = open;
        state.quotaForm.error = '';
        renderGrid();
        if (open) {
          const pctInp = dom.modulesGrid.querySelector('#qa-pct');
          if (pctInp) pctInp.focus();
        }
        return;
      }

      if (action === 'set-qa-account') {
        e.stopPropagation();
        const accId = actionEl.dataset.accountId;
        if (accId) {
          state.quotaForm.accountId = accId;
          renderGrid();
        }
        return;
      }

      if (action === 'set-qa-pool') {
        e.stopPropagation();
        const p = actionEl.dataset.pool;
        if (p === 'gemini' || p === '3p') {
          state.quotaForm.pool = p;
          renderGrid();
        }
        return;
      }

      if (action === 'set-qa-window') {
        e.stopPropagation();
        const wt = actionEl.dataset.window;
        if (wt === '7d' || wt === '5h') {
          state.quotaForm.windowType = wt;
          renderGrid();
        }
        return;
      }

      if (action === 'toggle-calib-lab' || action === 'load-quota-detail') {
        const key = actionEl.dataset.key;
        if (action === 'toggle-calib-lab') toggleQuotaDetail(key);
        else void loadQuotaDetail(key, true);
        renderGrid();
        return;
      }

      if (action === 'set-calib-auto') {
        state.config.quotaCalibMode = 'auto';
        renderGrid();
        await saveConfigPatch({ quotaCalibMode: 'auto' });
        await refreshQuotaOnly();
        return;
      }

      if (action === 'toggle-calib-factor') {
        if (actionEl.getAttribute('aria-disabled') === 'true') return;
        const factor = actionEl.dataset.factor;
        if (!['M', 'C', 'O'].includes(factor)) return;
        const pool = actionEl.dataset.pool;
        const wt = actionEl.dataset.wt;
        const matchedSum = (state.quotaData?.summaries || []).find(
          (s) => s.pool === pool && s.windowType === wt
        );
        const curActive = matchedSum?.estimation?.calibration?.activeFactors;
        const base = curActive
          ? { M: Boolean(curActive.M), C: Boolean(curActive.C), O: Boolean(curActive.O) }
          : { ...(state.config.quotaManualFactors || { M: false, C: false, O: false }) };
        const nextFactors = { ...base, [factor]: !base[factor] };
        state.config.quotaCalibMode = 'manual';
        state.config.quotaManualFactors = nextFactors;
        renderGrid();
        await saveConfigPatch({ quotaCalibMode: 'manual', quotaManualFactors: nextFactors });
        await refreshQuotaOnly();
        return;
      }

      if (action === 'toggle-current-anchors') {
        state.quotaEditingAnchorId = null;
        toggleQuotaDetail('anchors');
        renderGrid();
        return;
      }

      if (action === 'set-quota-win-filter') {
        e.stopPropagation();
        const w = actionEl.dataset.win;
        if (['all', '7d', '5h'].includes(w) && state.quotaAnchorWinFilter !== w) {
          state.quotaAnchorWinFilter = w;
          state.quotaEditingAnchorId = null;
          void loadQuotaDetail('anchors');
          renderGrid();
        }
        return;
      }

      if (action === 'filter-cycle-range') {
        e.stopPropagation();
        const sMs = Number(actionEl.dataset.startMs);
        const rawEndMs = Number(actionEl.dataset.endMs);
        if (!Number.isFinite(sMs) || !Number.isFinite(rawEndMs) || rawEndMs <= sMs) return;
        const nowMs = Date.now();
        const effEndMs = rawEndMs > nowMs && sMs < nowMs ? nowMs : rawEndMs;
        state.userChangedRange = true;
        state.rangeKey = 'custom';
        state.customFrom = toDatetimeLocalValue(sMs);
        state.customTo = toDatetimeLocalValue(effEndMs);
        if (dom.customFrom) dom.customFrom.value = state.customFrom;
        if (dom.customTo) dom.customTo.value = state.customTo;
        state.obsScatterSliceKey = '';
        state.obsSelectedSliceKey = '';
        state.obsCompareKeys = [];
        state.reqSpeed.model = 'all';
        state.reqSpeed.page = 1;
        state.reqSpeed.expandedKey = '';
        renderHeader();
        refreshAll(true);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }

      if (action === 'edit-5h-ratio') {
        e.stopPropagation();
        if (isReadOnlyMode()) return;
        const pool = actionEl.dataset.pool;
        if (pool !== 'gemini' && pool !== '3p') return;
        if (state.quotaEditingRatioPool === pool) {
          state.quotaEditingRatioPool = null;
          state.quotaEditingRatioDraft = '';
          state.quotaEditingRatioError = '';
        } else {
          state.quotaEditingRatioPool = pool;
          const r = Number(actionEl.dataset.ratio);
          state.quotaEditingRatioDraft = Number.isFinite(r) && r > 0 ? (r * 100).toFixed(1) : '';
          state.quotaEditingRatioError = '';
        }
        renderGrid();
        return;
      }

      if (action === 'cancel-5h-ratio') {
        e.stopPropagation();
        state.quotaEditingRatioPool = null;
        state.quotaEditingRatioDraft = '';
        state.quotaEditingRatioError = '';
        renderGrid();
        return;
      }

      if (action === 'save-5h-ratio' || action === 'reset-5h-ratio') {
        e.stopPropagation();
        if (isReadOnlyMode()) return;
        const pool = actionEl.dataset.pool;
        if (pool !== 'gemini' && pool !== '3p') return;
        const targetAcc =
          isMultiAccountActive() && state.accountId && state.accountId !== 'all'
            ? state.accountId
            : 'default';
        const scopedKey = `${targetAcc}:${pool}`;
        let nextVal = null;
        if (action === 'save-5h-ratio') {
          const pct = Number(String(state.quotaEditingRatioDraft || '').trim());
          if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
            state.quotaEditingRatioError = t('quota.couplingErrRange');
            renderGrid();
            return;
          }
          nextVal = Math.round((pct / 100) * 10000) / 10000;
        }
        const patchMap = { [scopedKey]: nextVal };
        if (nextVal === null) {
          delete state.config.quota5hRatioByPool[scopedKey];
          if (state.config.quota5hRatioByPool[pool] != null) {
            patchMap[pool] = null;
            delete state.config.quota5hRatioByPool[pool];
          }
        } else {
          state.config.quota5hRatioByPool[scopedKey] = nextVal;
        }
        state.quotaEditingRatioPool = null;
        state.quotaEditingRatioDraft = '';
        state.quotaEditingRatioError = '';
        renderGrid();
        await saveConfigPatch({ quota5hRatioByPool: patchMap });
        await refreshQuotaOnly();
        return;
      }

      if (action === 'edit-anchor-reset') {
        if (isReadOnlyMode()) return;
        const id = Number(actionEl.dataset.id);
        if (!Number.isFinite(id)) return;
        const anchor = state.quotaDetails.anchors?.items.find((a) => a.id === id);
        state.quotaEditingAnchorId = state.quotaEditingAnchorId === id ? null : id;
        const prefill =
          state.quotaEditingAnchorId != null && anchor?.resetAt != null ? fmtTimeShort(anchor.resetAt) : '';
        state.quotaEditingResetInput = prefill;
        state.quotaEditingOriginalText = prefill;
        state.quotaEditingError = '';
        state.quotaEditingSaving = false;
        renderGrid();
        return;
      }

      if (action === 'cancel-anchor-reset') {
        state.quotaEditingAnchorId = null;
        state.quotaEditingResetInput = '';
        state.quotaEditingOriginalText = '';
        state.quotaEditingError = '';
        state.quotaEditingSaving = false;
        renderGrid();
        return;
      }

      if (action === 'clear-anchor-reset') {
        if (isReadOnlyMode()) return;
        const id = Number(actionEl.dataset.id);
        if (!Number.isFinite(id)) return;
        state.quotaEditingSaving = true;
        state.quotaEditingError = '';
        renderGrid();
        try {
          await postJson('/api/quota/anchors/update', {
            id,
            resetAt: null,
            viewAccountId: state.accountId || 'all'
          });
          state.quotaEditingAnchorId = null;
          state.quotaEditingResetInput = '';
          state.quotaEditingOriginalText = '';
        } catch (err) {
          state.quotaEditingError = t('quota.updateFailed', { msg: err.message });
        } finally {
          state.quotaEditingSaving = false;
          renderGrid();
        }
        return;
      }

      if (action === 'save-anchor-reset') {
        if (isReadOnlyMode()) return;
        const id = Number(actionEl.dataset.id);
        if (!Number.isFinite(id)) return;
        const anchor = state.quotaDetails.anchors?.items.find((a) => a.id === id);
        if (!anchor) return;
        const rawVal = String(state.quotaEditingResetInput || '').trim();
        // Require non-empty modified text to save; clearing must use the explicit Clear button (I4/M4).
        if (!rawVal || rawVal === state.quotaEditingOriginalText) return;
        const cap = num(anchor.capturedAt ?? anchor.captured_at, Date.now());
        const wt = anchor.windowType ?? anchor.window_type ?? '7d';
        const parsed = parseResetInput(rawVal, cap, wt);
        if (!parsed.ok) {
          state.quotaEditingError = parsed.preview;
          renderGrid();
          return;
        }
        state.quotaEditingSaving = true;
        state.quotaEditingError = '';
        renderGrid();
        try {
          await postJson('/api/quota/anchors/update', {
            id,
            resetAt: parsed.ts,
            resetPrecisionMs: parsed.precisionMs,
            viewAccountId: state.accountId || 'all'
          });
          state.quotaEditingAnchorId = null;
          state.quotaEditingResetInput = '';
          state.quotaEditingOriginalText = '';
        } catch (err) {
          state.quotaEditingError = t('quota.updateFailed', { msg: err.message });
        } finally {
          state.quotaEditingSaving = false;
          renderGrid();
        }
        return;
      }

      if (action === 'delete-anchor') {
        if (isReadOnlyMode()) return;
        const id = Number(actionEl.dataset.id);
        if (!Number.isFinite(id)) return;
        try {
          await postJson('/api/quota/anchors/delete', {
            id,
            viewAccountId: state.accountId || 'all'
          });
          if (state.quotaEditingAnchorId === id) {
            state.quotaEditingAnchorId = null;
            state.quotaEditingResetInput = '';
          }
          renderGrid();
        } catch (err) {
          state.quotaForm.error = t('quota.deleteFailed', { msg: err.message });
          renderGrid();
        }
        return;
      }
    }
  });

  // Preserve Quota Form & Gap Breakpoint input values across light edits
  dom.modulesGrid.addEventListener('input', (e) => {
    const tgt = e.target;
    if (tgt.dataset?.obsGapInput === '1') {
      state.obsGapDraft = tgt.value;
      return;
    }
    if (tgt.dataset?.ratioInput) {
      state.quotaEditingRatioDraft = tgt.value;
      state.quotaEditingRatioError = '';
      return;
    }
    if (tgt.dataset?.editResetInput === '1') {
      state.quotaEditingResetInput = tgt.value;
      state.quotaEditingError = '';
      const id = Number(tgt.dataset.id);
      const anchor = state.quotaDetails.anchors?.items.find((a) => a.id === id);
      const wrap = tgt.closest('.anchor-edit-inline');
      if (anchor && wrap) {
        const trimmedVal = String(tgt.value || '').trim();
        const p = parseResetInput(
          trimmedVal,
          num(anchor.capturedAt ?? anchor.captured_at, Date.now()),
          anchor.windowType ?? anchor.window_type ?? '7d'
        );
        const saveBtn = wrap.querySelector('[data-action="save-anchor-reset"]');
        if (saveBtn) {
          saveBtn.disabled =
            state.quotaEditingSaving ||
            !trimmedVal ||
            trimmedVal === state.quotaEditingOriginalText ||
            !p.ok;
        }
        let hint = wrap.querySelector('.field-hint');
        if (!hint && tgt.value) {
          hint = document.createElement('div');
          hint.className = 'field-hint';
          wrap.appendChild(hint);
        }
        if (hint) {
          hint.textContent = tgt.value ? p.preview : '';
          hint.style.color = tgt.value ? (p.ok ? 'var(--ok)' : 'var(--bad)') : '';
        }
      }
      return;
    }
    if (tgt.id === 'qa-account') state.quotaForm.accountId = tgt.value;
    else if (tgt.id === 'qa-pool') state.quotaForm.pool = tgt.value;
    else if (tgt.id === 'qa-window') state.quotaForm.windowType = tgt.value;
    else if (tgt.id === 'qa-pct') state.quotaForm.remainingPct = tgt.value;
    else if (tgt.id === 'qa-reset') {
      state.quotaForm.resetInput = tgt.value;
      const hint = tgt.parentElement?.querySelector('.field-hint');
      if (hint) {
        const p = parseResetInput(tgt.value, getFormCapturedAtMs(), state.quotaForm.windowType);
        const targetAcc = isMultiAccountActive() ? (state.quotaForm.accountId || getDefaultQuotaFormAccountId()) : 'default';
        const inheritable = getInheritableResetAt(state.quotaForm.pool, state.quotaForm.windowType, targetAcc);
        const emptyHint = inheritable
          ? t('quota.resetInheritHint', { time: fmtResetClock(inheritable) })
          : t('quota.resetHint');
        hint.textContent = tgt.value ? p.preview : emptyHint;
        hint.style.color = tgt.value ? (p.ok ? 'var(--ok)' : 'var(--bad)') : '';
      }
    } else if (tgt.id === 'qa-custom-time') {
      state.quotaForm.customCaptureAt = tgt.value;
      const resetInputEl = dom.modulesGrid.querySelector('#qa-reset');
      if (resetInputEl && state.quotaForm.resetInput) {
        const hint = resetInputEl.parentElement?.querySelector('.field-hint');
        if (hint) {
          const p = parseResetInput(state.quotaForm.resetInput, getFormCapturedAtMs(), state.quotaForm.windowType);
          hint.textContent = p.preview;
          hint.style.color = p.ok ? 'var(--ok)' : 'var(--bad)';
        }
      }
    } else if (tgt.id === 'qa-note') state.quotaForm.note = tgt.value;
  });

  dom.modulesGrid.addEventListener('change', async (e) => {
    const tgt = e.target;
    if (tgt.id === 'qa-account') {
      state.quotaForm.accountId = tgt.value;
      renderGrid();
    } else if (tgt.id === 'qa-pool') {
      state.quotaForm.pool = tgt.value;
      renderGrid();
    } else if (tgt.id === 'qa-window') {
      state.quotaForm.windowType = tgt.value;
      renderGrid();
    } else if (tgt.dataset?.action === 'change-session-acc-target') {
      state.sessionAccTargetId = tgt.value;
    } else if (tgt.dataset?.action === 'change-session-sw-target') {
      state.sessionSwitchTargetId = tgt.value;
      state.sessionSwitchPreview = null;
    } else if (tgt.dataset?.action === 'select-obs-model') {
      state.obsModelFilter = tgt.value || 'all';
      state.obsSelectedSliceKey = '';
      state.obsCompareKeys = [];
      state.obsScatterSliceKey = '';
      renderGrid();
    } else if (tgt.dataset?.action === 'req-filter-model') {
      state.reqSpeed.model = tgt.value || 'all';
      state.reqSpeed.page = 1;
      await fetchRequestsPage();
    } else if (tgt.dataset?.action === 'req-sort-by') {
      state.reqSpeed.sort = tgt.value || 'time';
      state.reqSpeed.page = 1;
      await fetchRequestsPage();
    } else if (tgt.dataset?.action === 'req-page-size') {
      const sz = Number(tgt.value);
      if (Number.isFinite(sz) && sz >= 10 && sz <= 100) {
        state.reqSpeed.pageSize = sz;
        state.reqSpeed.page = 1;
        await fetchRequestsPage();
      }
    } else if (tgt.dataset?.action === 'select-session') {
      state.selectedConversationId = tgt.value || '';
      state.sessionAccMenuOpen = false;
      state.sessionSwitchPreview = null;
      state.sessionAccError = '';
      await refreshAll(true);
    } else if (tgt.dataset?.action === 'toggle-quota-est-layer') {
      const layer = tgt.dataset.layer;
      if (['useHistory', 'useCrossWindow', 'useCrossAccount', 'useTierPriors'].includes(layer)) {
        await updateQuotaEstimationSettings({ [layer]: Boolean(tgt.checked) });
      }
    } else if (tgt.dataset?.action === 'set-pool-anchor') {
      const pool = tgt.dataset.pool;
      const modelId = tgt.value;
      if (!pool || !modelId) return;
      const key =
        isMultiAccountActive() && state.accountId && state.accountId !== 'all'
          ? `${state.accountId}:${pool}`
          : pool;
      const nextAnchors = { ...(state.config.quotaAnchorsByPool || {}), [key]: modelId };
      state.config.quotaAnchorsByPool = nextAnchors;
      await saveConfigPatch({ quotaAnchorsByPool: nextAnchors });
      await refreshQuotaOnly();
    }
  });

  dom.modulesGrid.addEventListener('submit', async (e) => {
    if (e.target.id !== 'quota-anchor-form') return;
    e.preventDefault();
    if (isReadOnlyMode()) return;
    const f = state.quotaForm;
    const rawStr = String(f.remainingPct ?? '').trim();
    const pctVal = Number(rawStr);
    if (!rawStr || !Number.isFinite(pctVal) || pctVal < 0 || pctVal > 100) {
      f.error = t('quota.invalidPct');
      renderGrid();
      return;
    }

    const capturedAt = getFormCapturedAtMs(f);
    const parsedReset = parseResetInput(f.resetInput, capturedAt, f.windowType);
    if (!parsedReset.ok) {
      f.error = parsedReset.preview;
      renderGrid();
      return;
    }

    f.submitting = true;
    f.error = '';
    renderGrid();

    try {
      const loggedAccountId = isMultiAccountActive()
        ? (f.accountId || getDefaultQuotaFormAccountId())
        : 'default';
      const res = await postJson('/api/quota/anchors', {
        accountId: loggedAccountId,
        viewAccountId: state.accountId || 'all',
        pool: f.pool,
        windowType: f.windowType,
        remainingPct: Math.round(pctVal * 100) / 100,
        rawInput: rawStr,
        capturedAt,
        resetAt: parsedReset.ts,
        resetPrecisionMs: parsedReset.precisionMs,
        note: f.note.trim() || null
      });
      if (res.nearSwitch && isMultiAccountActive()) {
        state.quotaNearSwitchWarn = {
          switchAccountId: res.nearSwitch.accountId,
          effectiveFromMs: res.nearSwitch.effectiveFromMs,
          deltaMs: res.nearSwitch.deltaMs,
          loggedAccountId
        };
      } else {
        state.quotaNearSwitchWarn = null;
      }
      f.remainingPct = '';
      f.note = '';
      f.resetInput = '';
      f.captureOffsetMin = 0;
      state.quotaFormOpen = false;
    } catch (err) {
      f.error = t('quota.recordFailed', { msg: err.message });
    } finally {
      f.submitting = false;
      renderGrid();
    }
  });

  // Keyboard toggle on card headers & inline ratio save
  dom.modulesGrid.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target?.dataset?.ratioInput) {
      e.preventDefault();
      const saveBtn = e.target.closest('.quota-coupling-edit')?.querySelector('[data-action="save-5h-ratio"]');
      if (saveBtn) saveBtn.click();
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const head = e.target.closest('.card-head[data-action="toggle-card"]');
    if (head && e.target === head) {
      e.preventDefault();
      head.click();
    }
  });

  // Smooth horizontal wheel scroll inside scatter slice chip strip
  dom.modulesGrid.addEventListener(
    'wheel',
    (e) => {
      const strip = e.target.closest?.('.obs-scatter-strip');
      if (!strip || strip.scrollWidth <= strip.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        strip.scrollLeft += e.deltaY;
      }
    },
    { passive: false }
  );

  // Settings Drawer Delegation
  dom.settingsBody.addEventListener('click', async (e) => {
    if (e.target.closest('.help-tip')) return;
    if (state.openDropdown && !e.target.closest('.req-dd-wrap')) {
      const prevScope = dropdownScopeOf(state.openDropdown);
      state.openDropdown = '';
      if (prevScope && prevScope !== 'settings') rerenderDropdownScope(prevScope);
    }
    const actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;

    if (action === 'retry-ui-state-save') {
      e.stopPropagation();
      if (!isReadOnlyMode() && (state.uiStateFailedPatch || state.uiStatePendingPatch)) {
        if (state.uiStateRetryTimer) {
          clearTimeout(state.uiStateRetryTimer);
          state.uiStateRetryTimer = null;
        }
        state.uiStateRetryCount = 0;
        state.uiStatePendingPatch = mergeUiStatePatchObjects(
          state.uiStateFailedPatch,
          state.uiStatePendingPatch
        );
        state.uiStateFailedPatch = null;
        state.uiStateSaveError = '';
        renderHeader();
        if (state.settingsOpen) renderSettingsIfNotEditing();
        void flushPendingUiStatePatches();
      }
      return;
    }

    if (action === 'toggle-custom-dd') {
      e.stopPropagation();
      toggleCustomDropdown(actionEl.dataset.dd || '');
      return;
    }

    if (action === 'pick-refresh-sec') {
      e.stopPropagation();
      state.openDropdown = '';
      const val = Number(actionEl.dataset.value);
      state.config.refreshSec = Number.isFinite(val) ? val : 30;
      resetRefreshTimer();
      renderHeader();
      renderSettings();
      await saveConfigPatch({ refreshSec: state.config.refreshSec });
      return;
    }

    if (action === 'pick-acc-merge-to') {
      e.stopPropagation();
      state.openDropdown = '';
      state.accSettings.mergeToId = actionEl.dataset.value || '';
      renderSettings();
      return;
    }

    if (action === 'pick-acc-merge-anchor') {
      e.stopPropagation();
      state.openDropdown = '';
      state.accSettings.mergeAnchorAction = actionEl.dataset.value === 'delete' ? 'delete' : 'reassign';
      renderSettings();
      return;
    }

    if (action === 'toggle-aq-disclosure') {
      e.stopPropagation();
      state.autoQuota.disclosureOpen = !state.autoQuota.disclosureOpen;
      renderSettings();
      return;
    }

    if (action === 'toggle-aq-advanced') {
      e.stopPropagation();
      state.autoQuota.advancedOpen = !state.autoQuota.advancedOpen;
      renderSettings();
      return;
    }

    if (action === 'load-quota-detail') {
      void loadQuotaDetail(actionEl.dataset.key, true);
      renderSettings();
      return;
    }

    if (action === 'toggle-global-resets-list') {
      e.stopPropagation();
      toggleQuotaDetail('resets');
      renderSettings();
      return;
    }

    if (action === 'toggle-global-reset-form') {
      e.stopPropagation();
      const gr = state.globalResetUi;
      gr.formOpen = !gr.formOpen;
      gr.error = '';
      gr.msg = '';
      if (gr.formOpen && gr.timeMode === 'custom' && !gr.customAt) {
        gr.customAt = toDatetimeLocalValue(Date.now());
      }
      renderSettings();
      return;
    }

    if (action === 'set-gr-time-mode') {
      e.stopPropagation();
      const gr = state.globalResetUi;
      gr.timeMode = actionEl.dataset.mode === 'custom' ? 'custom' : 'now';
      if (gr.timeMode === 'custom' && !gr.customAt) {
        gr.customAt = toDatetimeLocalValue(Date.now());
      }
      gr.error = '';
      renderSettings();
      return;
    }

    if (action === 'set-gr-pool') {
      e.stopPropagation();
      const p = actionEl.dataset.pool;
      state.globalResetUi.pool = p === '3p' || p === 'all' ? p : 'gemini';
      renderSettings();
      return;
    }

    if (action === 'delete-global-reset') {
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      const id = Number(actionEl.dataset.id);
      if (!Number.isInteger(id) || id <= 0) return;
      const gr = state.globalResetUi;
      gr.busy = true;
      gr.error = '';
      gr.msg = '';
      renderSettings();
      try {
        await postJson('/api/quota/global-resets/delete', {
          id,
          viewAccountId: state.accountId || 'all'
        });
        gr.msg = t('globalReset.deletedMsg');
        renderGrid();
      } catch (err) {
        gr.error = err.message;
      } finally {
        gr.busy = false;
        renderSettings();
      }
      return;
    }

    if (action === 'pick-aq-provider') {
      e.stopPropagation();
      state.openDropdown = '';
      if (isReadOnlyMode()) return;
      const val = actionEl.dataset.value || 'agy_cli';
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), provider: val };
      renderSettings();
      await saveConfigPatch({ autoQuota: { provider: val } });
      return;
    }

    if (action === 'pick-sync-auto-interval') {
      e.stopPropagation();
      state.openDropdown = '';
      if (isReadOnlyMode() || !syncUiRef?.setAutoSyncMinutes) return;
      await syncUiRef.setAutoSyncMinutes(Number(actionEl.dataset.value || 0));
      return;
    }

    if (action === 'pick-aq-interval') {
      e.stopPropagation();
      state.openDropdown = '';
      if (isReadOnlyMode()) return;
      const mins = Math.max(5, Math.min(1440, Math.round(Number(actionEl.dataset.value) || 30)));
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), intervalMinutes: mins };
      renderSettings();
      renderGrid();
      await saveConfigPatch({ autoQuota: { intervalMinutes: mins } });
      fetchAutoQuotaStatus();
      return;
    }

    if (action === 'open-onboarding-all') {
      e.stopPropagation();
      if (isReadOnlyMode() || isMiniModeActive()) return;
      openOnboardingModal({ showAll: true });
      return;
    }

    if (action === 'toggle-settings-section') {
      e.stopPropagation();
      const secKey = actionEl.dataset.section || '';
      if (secKey) toggleSettingsSection(secKey);
      return;
    }

    if (action === 'set-acc-desktop-sync-mode') {
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      const mode = actionEl.dataset.mode;
      if (!['auto', 'prompt', 'off'].includes(mode)) return;
      const as = state.accSettings;
      as.busy = true;
      as.error = '';
      try {
        const nextSettings = await postJson('/api/accounts/settings', {
          desktopSyncMode: mode
        });
        if (state.accountsState) {
          state.accountsState.settings = nextSettings;
        }
        await fetchSwitchProposals({ silent: true });
        renderSwitchBanners();
      } catch (err) {
        as.error = err.message || t('common.readFailed');
      } finally {
        as.busy = false;
        renderSettings();
      }
      return;
    }

    if (action === 'cli-wizard-start') {
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      const mode = actionEl.dataset.mode === 'switch' ? 'switch' : actionEl.dataset.mode === 'login' ? 'login' : 'auto';
      await startCliWizard(mode);
      return;
    }

    if (action === 'cli-wizard-confirm-switch') {
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      await confirmCliWizardSwitch();
      return;
    }

    if (action === 'cli-wizard-cancel') {
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      await cancelCliWizard();
      return;
    }

    if (action === 'switcher-open-install') {
      e.stopPropagation();
      openSwitcherModal({ mode: 'install' });
      return;
    }

    if (action === 'switcher-uninstall') {
      e.stopPropagation();
      openSwitcherModal({ mode: 'uninstall' });
      return;
    }

    if (action === 'switcher-refresh') {
      e.stopPropagation();
      await fetchAccountSwitcherStatus();
      return;
    }

    if (action === 'switcher-copy-cmd') {
      e.stopPropagation();
      const cmd = state.accountSwitcher.data?.installCommand || 'node extras/account-switcher/bin/agy-switcher.mjs install';
      const ok = await copyTextWithFallback(cmd);
      if (ok) {
        state.accountSwitcher.copyStatus = t('accounts.switcherCopied');
        renderSettings();
        setTimeout(() => {
          state.accountSwitcher.copyStatus = '';
          renderSettingsIfNotEditing();
        }, 1800);
      }
      return;
    }

    if (action === 'switcher-capture') {
      e.stopPropagation();
      await captureAccountSwitcherSlot({ fromWizard: actionEl.dataset.fromWizard === '1' });
      return;
    }

    if (action === 'switcher-switch') {
      e.stopPropagation();
      await switchAccountSwitcherSlot(actionEl.dataset.slotId || '');
      return;
    }

    if (action === 'switcher-remove') {
      e.stopPropagation();
      openSwitcherModal({
        mode: 'remove',
        slotId: actionEl.dataset.slotId || '',
        slotName: actionEl.dataset.slotName || ''
      });
      return;
    }

    if (action === 'switcher-recover') {
      e.stopPropagation();
      await recoverAccountSwitcher();
      return;
    }

    if (action === 'switcher-scope') {
      e.stopPropagation();
      state.accountSwitcher.scope = actionEl.dataset.scope === 'cli+hub' ? 'cli+hub' : 'cli';
      renderSettings();
      return;
    }

    if (action === 'cli-wizard-copy-url') {
      e.stopPropagation();
      const url = state.cliWizard?.data?.authUrl || '';
      if (url) {
        const ok = await copyTextWithFallback(url);
        state.cliWizard.copyStatus = ok ? t('accounts.cliWizardCopied') : '';
        if (!ok) {
          const inp = dom.settingsBody?.querySelector('.cli-wizard-url-input');
          if (inp && typeof inp.select === 'function') {
            inp.focus();
            inp.select();
          }
        }
        renderSettings();
        if (ok) {
          setTimeout(() => {
            state.cliWizard.copyStatus = '';
            renderSettingsIfNotEditing();
          }, 1600);
        }
      }
      return;
    }

    if (action === 'pick-aq-account') {
      e.stopPropagation();
      state.openDropdown = '';
      if (isReadOnlyMode()) return;
      const rawVal = actionEl.dataset.value || 'timeline';
      const patch = rawVal.startsWith('fixed:')
        ? { accountMode: 'fixed', accountId: rawVal.slice(6) }
        : { accountMode: 'timeline', accountId: '' };
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), ...patch };
      state.autoQuota.msg = '';
      state.autoQuota.msgTone = '';
      renderSettings();
      if (isModuleActiveForView('quota-budget')) renderGrid();
      await saveConfigPatch({ autoQuota: patch });
      fetchAutoQuotaStatus();
      return;
    }

    if (action === 'probe-auto-quota') {
      e.stopPropagation();
      state.autoQuota.msg = '';
      await fetchAutoQuotaStatus({ forceProbe: true });
      return;
    }

    if (action === 'install-agy-cli') {
      e.stopPropagation();
      await triggerAgyCliInstall();
      return;
    }

    if (action === 'update-agy-cli') {
      e.stopPropagation();
      await triggerAgyCliUpdate();
      return;
    }

    if (action === 'sync-auto-quota-now') {
      e.stopPropagation();
      await triggerAutoQuotaSync();
      return;
    }

    if (action === 'set-quota-est-mode') {
      e.stopPropagation();
      const mode = actionEl.dataset.mode === 'hierarchical' ? 'hierarchical' : 'legacy';
      await updateQuotaEstimationSettings({ mode });
      return;
    }

    if (action === 'toggle-priors-editor') {
      e.stopPropagation();
      state.quotaPriors.expanded = !(state.quotaPriors.expanded !== false);
      if (state.quotaPriors.expanded && !state.quotaPriors.data) {
        await loadQuotaPriors();
      } else {
        renderSettings();
      }
      return;
    }

    if (action === 'save-quota-priors') {
      e.stopPropagation();
      await saveQuotaPriorOverrides();
      return;
    }

    if (action === 'reset-quota-priors') {
      e.stopPropagation();
      await resetQuotaPriorOverrides();
      return;
    }

    if (action === 'sync-quota-priors') {
      e.stopPropagation();
      await syncQuotaPriorsFromGitHub();
      return;
    }

    if (action === 'copy-aq-install-cmd') {
      e.stopPropagation();
      const cmd = actionEl.dataset.cmd || '';
      if (!cmd) return;
      const ok = await copyTextWithFallback(cmd);
      state.autoQuota.copyStatus = ok ? t('common.copied') : t('common.copyFailed');
      renderSettings();
      setTimeout(() => {
        state.autoQuota.copyStatus = '';
        renderSettingsIfNotEditing();
      }, 1800);
      return;
    }

    if (action === 'copy-aq-bridge-snippet') {
      e.stopPropagation();
      const snippet = state.autoQuota.providersData?.bridgeSnippet?.settingsSnippet || '';
      if (!snippet) return;
      const ok = await copyTextWithFallback(snippet);
      state.autoQuota.bridgeCopyStatus = ok ? t('common.copied') : t('common.copyFailed');
      renderSettings();
      setTimeout(() => {
        state.autoQuota.bridgeCopyStatus = '';
        renderSettingsIfNotEditing();
      }, 1800);
      return;
    }

    if (action === 'set-lang') {
      const nextLang = normalizeLang(actionEl.dataset.lang) || 'zh-CN';
      state.query.lang = null; // explicit user choice overrides query param in current view
      state.config.lang = nextLang;
      renderAll();
      await saveConfigPatch({ lang: nextLang });
      return;
    }

    if (action === 'set-tps-agg') {
      const mode = actionEl.dataset.mode === 'p50' ? 'p50' : 'weighted';
      state.config.tpsAggMode = mode;
      renderAll();
      await saveConfigPatch({ tpsAggMode: mode });
      return;
    }

    if (action === 'set-update-mode') {
      if (isReadOnlyMode()) return;
      const mode = actionEl.dataset.mode;
      if (!['auto', 'notify', 'off'].includes(mode)) return;
      state.config.updateMode = mode;
      renderSettings();
      await saveConfigPatch({ updateMode: mode });
      fetchUpdateStatus();
      return;
    }

    if (action === 'check-update') {
      await triggerUpdateCheck();
      return;
    }

    if (action === 'apply-update') {
      await triggerUpdateApply();
      return;
    }

    if (action === 'rollback-update') {
      await triggerUpdateRollback();
      return;
    }

    if (action === 'move-module') {
      const mod = actionEl.dataset.module;
      const dir = Number(actionEl.dataset.dir);
      const arr = [...state.config.moduleOrder];
      const idx = arr.indexOf(mod);
      const nextIdx = idx + dir;
      if (idx < 0 || nextIdx < 0 || nextIdx >= arr.length) return;
      [arr[idx], arr[nextIdx]] = [arr[nextIdx], arr[idx]];
      state.config.moduleOrder = arr;
      renderAll();
      await saveConfigPatch({ moduleOrder: arr });
      return;
    }

    if (action === 'rebuild-index') {
      if (isReadOnlyMode()) return;
      state.rebuilding = true;
      state.rebuildMsg = '';
      renderSettings();
      try {
        const res = await postJson('/api/index/rebuild', {});
        if (res.indexStatus) state.indexStatus = res.indexStatus;
        state.rebuildMsg = t('settings.rebuildDone', {
          dbs: num(res.scannedDbs ?? res.indexStats?.scannedDbs, 0),
          ms: num(res.elapsedMs ?? res.indexStats?.elapsedMs, 0)
        });
        await refreshAll(true);
      } catch (err) {
        state.rebuildMsg = t('settings.rebuildFail', { msg: err.message });
      } finally {
        state.rebuilding = false;
        renderSettings();
      }
      return;
    }

    if (action === 'sync-pricing') {
      if (isReadOnlyMode()) return;
      state.pricing.syncing = true;
      state.pricing.syncMsg = '';
      renderSettings();
      try {
        const res = await postJson('/api/pricing/sync', {});
        if (res.pricing) state.pricing.data = res.pricing;
        if (res.syncedAt) state.pricingStatus.lastSyncedAt = res.syncedAt;
        state.pricing.syncMsg = res.ok
          ? res.remoteTotalCount != null && Number.isFinite(Number(res.remoteTotalCount))
            ? t('settings.syncOkFiltered', { total: num(res.remoteTotalCount, 0), n: num(res.matchedCount, 0) })
            : t('settings.syncOk', { n: num(res.matchedCount, 0) })
          : t('settings.syncErr', { msg: res.error || t('common.unknown') });
      } catch (err) {
        state.pricing.syncMsg = t('settings.syncFail', { msg: err.message });
      } finally {
        state.pricing.syncing = false;
        renderSettings();
      }
      return;
    }

    if (action === 'toggle-pricing-list') {
      state.pricing.expanded = !state.pricing.expanded;
      if (state.pricing.expanded && !state.pricing.data) {
        await loadPricingList();
      } else {
        renderSettings();
      }
      return;
    }

    if (action === 'toggle-edit-price') {
      if (isReadOnlyMode()) return;
      const id = actionEl.dataset.id;
      if (state.pricing.editingId === id) {
        state.pricing.editingId = null;
        state.pricing.draft = null;
        state.pricing.editingVersion = null;
      } else {
        editModelPrice(id);
      }
      renderSettings();
      return;
    }

    if (action === 'reset-price-override') {
      if (isReadOnlyMode()) return;
      const id = actionEl.dataset.id;
      try {
        const payload = {
          canonicalId: id,
          override: null
        };
        if (state.pricing.data && typeof state.pricing.data.overrideVersions === 'object') {
          payload.expectedVersion = String(state.pricing.data.overrideVersions[id] || '');
        }
        state.pricing.data = await postJson('/api/pricing/overrides', payload);
        state.pricing.editingId = null;
        state.pricing.draft = null;
        state.pricing.editingVersion = null;
        renderSettings();
        refreshAll(true);
      } catch (err) {
        if (err?.status === 409) {
          await loadPricingList();
          state.pricing.editingId = null;
          state.pricing.draft = null;
          state.pricing.editingVersion = null;
        }
        state.pricing.syncMsg = t('settings.restoreFail', { msg: err.message });
        renderSettings();
      }
      return;
    }

    const probeIdentityForAddAccount = async ({ force = true, overwrite = false } = {}) => {
      const as = state.accSettings;
      if (isReadOnlyMode()) return;
      if (as.probingIdentity) {
        as.pendingReprobe = { force, overwrite, sessionSeq: as.addSessionSeq || 0 };
        return;
      }
      const mySeq = as.addSessionSeq || 0;
      // Snapshot per-field edit versions so any manual typing during the in-flight probe is NEVER overwritten.
      const snapNameVer = as.addNameVer || 0;
      const snapEmailVer = as.addEmailVer || 0;
      const snapTierVer = as.addTierVer || 0;
      as.probingIdentity = true;
      as.probeInfo = '';
      renderSettingsIfNotEditing();
      try {
        const res = await postJson('/api/accounts/probe-identity', { force });
        if (!as.addOpen || (as.addSessionSeq || 0) !== mySeq) return;
        // Never auto-prefill stale cached snapshots as fresh login identity.
        if (res?.ok && res.email && !res.cached) {
          state.lastDetectedIdentity = {
            email: res.email,
            plan_tier: res.planTier || '',
            tier: res.tier || 'unknown',
            capturedAt: res.capturedAt || Date.now(),
          };
          if (res.alreadyBoundAccount) {
            as.probeInfo = t('accounts.probeAddAlreadyBound', {
              email: res.email,
              acc: res.alreadyBoundAccount.name || res.alreadyBoundAccount.id,
            });
          } else {
            if ((as.addEmailVer || 0) === snapEmailVer && (overwrite || !String(as.addEmail || '').trim())) {
              as.addEmail = res.email;
            }
            if ((as.addNameVer || 0) === snapNameVer && (overwrite || !String(as.addName || '').trim())) {
              as.addName = res.suggestedName || suggestNameFromEmail(res.email);
            }
            if (
              (as.addTierVer || 0) === snapTierVer &&
              (overwrite || !as.addTier || as.addTier === 'unknown') &&
              res.tier &&
              res.tier !== 'unknown'
            ) {
              as.addTier = res.tier;
            }
            as.probeInfo = t('accounts.probeAddFilled', { email: res.email });
          }
        } else if (res?.code === 'unsupported_platform' || res?.code === 'pty_unavailable') {
          as.probeInfo = t('accounts.probeAddUnsupported');
        } else {
          as.probeInfo = t('accounts.probeAddNotFound');
        }
      } catch {
        if (as.addOpen && (as.addSessionSeq || 0) === mySeq) as.probeInfo = t('accounts.probeAddNotFound');
      } finally {
        as.probingIdentity = false;
        const queued = as.pendingReprobe;
        as.pendingReprobe = null;
        if (queued && as.addOpen && queued.sessionSeq === (as.addSessionSeq || 0)) {
          void probeIdentityForAddAccount({ force: queued.force, overwrite: queued.overwrite });
        } else if (as.addOpen && (as.addSessionSeq || 0) === mySeq) {
          const active = document.activeElement;
          const isTypingInAdd =
            active &&
            (active.id === 'set-acc-add-name' ||
              active.id === 'set-acc-add-email' ||
              active.id === 'set-acc-add-note');
          if (!isTypingInAdd) {
            renderSettings();
          } else {
            // Sync filled fields, tier dropdown label, probe status text, and button directly without stealing focus
            const nameEl = dom.settingsBody.querySelector('#set-acc-add-name');
            const emailEl = dom.settingsBody.querySelector('#set-acc-add-email');
            if (nameEl && (as.addNameVer || 0) === snapNameVer && as.addName) nameEl.value = as.addName;
            if (emailEl && (as.addEmailVer || 0) === snapEmailVer && as.addEmail) emailEl.value = as.addEmail;
            const tierBtn = dom.settingsBody.querySelector('[data-action="toggle-custom-dd"][data-dd="set-acc-add-tier"]');
            if (tierBtn) {
              const lblEl = tierBtn.querySelector('.truncate');
              const tierKey = `accounts.tiers.${as.addTier || 'unknown'}`;
              const tierLbl = t(tierKey);
              if (lblEl && tierLbl && tierLbl !== tierKey) lblEl.textContent = tierLbl;
            }
            const infoEl = dom.settingsBody.querySelector('[data-acc-probe-info]');
            if (infoEl) {
              infoEl.textContent = as.probeInfo || '';
              infoEl.classList.toggle('hidden', !as.probeInfo);
            }
            const probeBtn = dom.settingsBody.querySelector('[data-action="probe-acc-add-identity"]');
            if (probeBtn) {
              probeBtn.disabled = Boolean(as.adding);
              probeBtn.textContent = t('accounts.probeAddBtn');
            }
          }
        }
      }
    };

    if (action === 'toggle-acc-add') {
      if (isReadOnlyMode()) return;
      const as = state.accSettings;
      as.addSessionSeq = (as.addSessionSeq || 0) + 1;
      as.addOpen = true;
      as.addColor = pickUnusedAccountColor();
      as.error = '';
      as.msg = '';
      as.probeInfo = '';
      as.addNameVer = 0;
      as.addEmailVer = 0;
      as.addTierVer = 0;
      renderSettings();
      const inp = dom.settingsBody.querySelector('#set-acc-add-name');
      if (inp) inp.focus();
      void probeIdentityForAddAccount({ force: true, overwrite: false });
      return;
    }

    if (action === 'probe-acc-add-identity') {
      if (isReadOnlyMode()) return;
      await probeIdentityForAddAccount({ force: true, overwrite: true });
      return;
    }

    if (action === 'prefill-acc-identity') {
      if (isReadOnlyMode()) return;
      const snap = getRecentUnboundIdentity();
      if (!snap) return;
      const as = state.accSettings;
      as.addEmail = snap.email || '';
      if (snap.tier && snap.tier !== 'unknown') as.addTier = snap.tier;
      if (!as.addName && snap.email) as.addName = suggestNameFromEmail(snap.email);
      renderSettings();
      return;
    }

    if (action === 'pick-acc-add-tier') {
      e.stopPropagation();
      state.openDropdown = '';
      state.accSettings.addTier = actionEl.dataset.value || 'unknown';
      state.accSettings.addTierVer = (state.accSettings.addTierVer || 0) + 1;
      renderSettings();
      return;
    }

    if (action === 'pick-acc-edit-tier') {
      e.stopPropagation();
      state.openDropdown = '';
      state.accSettings.editTier = actionEl.dataset.value || 'unknown';
      renderSettings();
      return;
    }

    if (action === 'cancel-acc-add') {
      state.accSettings.addSessionSeq = (state.accSettings.addSessionSeq || 0) + 1;
      state.accSettings.pendingReprobe = null;
      state.accSettings.addOpen = false;
      state.accSettings.addName = '';
      state.accSettings.addEmail = '';
      state.accSettings.addTier = 'unknown';
      state.accSettings.probeInfo = '';
      state.accSettings.error = '';
      renderSettings();
      return;
    }

    if (action === 'pick-acc-add-color') {
      if (isReadOnlyMode()) return;
      state.accSettings.addColor = safeColor(actionEl.dataset.color);
      renderSettings();
      return;
    }

    if (action === 'pick-acc-edit-color') {
      if (isReadOnlyMode()) return;
      state.accSettings.editColor = safeColor(actionEl.dataset.color);
      renderSettings();
      return;
    }

    if (action === 'toggle-acc-edit') {
      if (isReadOnlyMode()) return;
      const id = actionEl.dataset.id;
      const as = state.accSettings;
      as.error = '';
      as.msg = '';
      as.mergingId = null;
      if (as.editingId === id) {
        as.editingId = null;
      } else {
        const acc = getAccountById(id);
        if (!acc) return;
        as.editingId = id;
        as.editName = acc.name || '';
        as.editEmail = acc.externalEmail || '';
        as.editTier = acc.tier || 'unknown';
        as.editColor = safeColor(acc.color);
        as.editNote = acc.note || '';
      }
      renderSettings();
      return;
    }

    if (action === 'cancel-acc-edit') {
      state.accSettings.editingId = null;
      state.accSettings.error = '';
      renderSettings();
      return;
    }

    if (action === 'toggle-acc-archive') {
      if (isReadOnlyMode()) return;
      const id = actionEl.dataset.id;
      const archived = actionEl.dataset.archived === '1';
      const as = state.accSettings;
      as.busy = true;
      as.error = '';
      as.msg = '';
      renderSettings();
      try {
        const res = await postJson('/api/accounts/update', { id, archived });
        if (res.state) {
          state.accountsState = res.state;
          reconcileSelectedAccount();
        }
        as.editingId = null;
        as.mergingId = null;
        renderAll();
        await refreshAll(true);
      } catch (err) {
        as.error = err.message;
      } finally {
        as.busy = false;
        renderSettings();
      }
      return;
    }

    if (action === 'toggle-acc-merge') {
      if (isReadOnlyMode()) return;
      const id = actionEl.dataset.id;
      const as = state.accSettings;
      as.error = '';
      as.msg = '';
      as.editingId = null;
      if (as.mergingId === id) {
        as.mergingId = null;
      } else {
        const others = (state.accountsState?.accounts || []).filter((x) => x.id !== id);
        if (!others.length) return;
        as.mergingId = id;
        as.mergeToId = others.some((x) => x.id === 'default') ? 'default' : others[0].id;
        as.mergeAnchorAction = 'reassign';
      }
      renderSettings();
      return;
    }

    if (action === 'cancel-acc-merge') {
      state.accSettings.mergingId = null;
      state.accSettings.error = '';
      renderSettings();
      return;
    }

    if (action === 'toggle-acc-switches') {
      toggleQuotaDetail('switches');
      renderSettings();
      return;
    }

    if (action === 'open-acc-switch-from-settings') {
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      closeSettings();
      state.accSwitchOpen = true;
      state.accSwitchForm.timeMode = 'custom';
      state.accSwitchForm.customAt = toDatetimeLocalValue(Date.now());
      state.accSwitchForm.preview = null;
      state.accSwitchForm.detectResult = null;
      state.accSwitchForm.editingSwitchId = null;
      state.accSwitchForm.error = '';
      renderAccountSwitchPopover();
      return;
    }

    if (action === 'undo-acc-switch') {
      if (isReadOnlyMode()) return;
      const id = Number(actionEl.dataset.id);
      if (!Number.isFinite(id)) return;
      const as = state.accSettings;
      as.busy = true;
      as.error = '';
      as.msg = '';
      renderSettings();
      try {
        const res = await postJson('/api/accounts/switch/undo', { switchId: id });
        state.dismissedNoticeIds.add(id);
        let autoFollowedId = null;
        if (res.state) {
          autoFollowedId = updateAccountsState(res.state, { switchScope: 'cli' });
        }
        as.msg = t('accounts.undoneMsg');
        renderAll();
        if (autoFollowedId) {
          await saveConfigPatch({ defaultAccountId: autoFollowedId });
        }
        await refreshAll(true);
      } catch (err) {
        as.error = err.message;
      } finally {
        as.busy = false;
        renderSettings();
      }
      return;
    }

    if (action === 'delete-acc-switch') {
      if (isReadOnlyMode()) return;
      const id = Number(actionEl.dataset.id);
      if (!Number.isFinite(id)) return;
      const as = state.accSettings;
      as.busy = true;
      as.error = '';
      as.msg = '';
      renderSettings();
      try {
        const res = await postJson('/api/accounts/switch/delete', { id });
        let autoFollowedId = null;
        if (res.state) {
          autoFollowedId = updateAccountsState(res.state);
        }
        renderAll();
        if (autoFollowedId) {
          await saveConfigPatch({ defaultAccountId: autoFollowedId });
        }
        await refreshAll(true);
      } catch (err) {
        as.error = err.message;
      } finally {
        as.busy = false;
        renderSettings();
      }
      return;
    }

    if (action === 'set-view-mode') {
      e.stopPropagation();
      const rawMode = actionEl.dataset.mode;
      const mode = rawMode === 'rail' ? 'rail' : rawMode === 'mini' ? 'mini' : 'standard';
      toggleMiniMode(mode);
      renderSettings();
      return;
    }

    if (action === 'open-popout-from-settings') {
      e.stopPropagation();
      openPopoutModal();
      return;
    }

    if (action === 'companion-apply-settings') {
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      const rawPort = Number(state.popout.portDraft);
      const port = Number.isFinite(rawPort) ? Math.max(1024, Math.min(65535, Math.round(rawPort))) : 19415;
      state.popout.portDraft = String(port);
      await saveCompanionConfig({
        port,
        readOnly: Boolean(state.popout.readOnlyDraft),
      });
      return;
    }

    if (action === 'companion-copy-url') {
      e.stopPropagation();
      const url = actionEl.dataset.url || '';
      const ok = await copyTextWithFallback(url);
      state.popout.copyUrlStatus = ok ? t('common.copied') : t('common.copyFailed');
      renderSettings();
      setTimeout(() => {
        state.popout.copyUrlStatus = '';
        renderSettingsIfNotEditing();
      }, 1800);
      return;
    }

    if (action === 'companion-copy-ssh') {
      e.stopPropagation();
      const cmd = actionEl.dataset.cmd || '';
      const ok = await copyTextWithFallback(cmd);
      state.popout.copySshStatus = ok ? t('common.copied') : t('common.copyFailed');
      renderSettings();
      setTimeout(() => {
        state.popout.copySshStatus = '';
        renderSettingsIfNotEditing();
      }, 1800);
      return;
    }
  });

  dom.settingsBody.addEventListener('input', (e) => {
    const tgt = e.target;
    if (tgt.id === 'set-companion-port') {
      state.popout.portDraft = tgt.value;
      return;
    }
    if (tgt.dataset?.priorKey) {
      state.quotaPriors.drafts[tgt.dataset.priorKey] = tgt.value;
      state.quotaPriors.error = '';
      state.quotaPriors.msg = '';
      return;
    }
    const as = state.accSettings;
    const createForm = tgt.closest?.('form[data-action="create-account"]');
    if (createForm) {
      if (tgt.name === 'name') {
        as.addName = tgt.value;
        as.addNameVer = (as.addNameVer || 0) + 1;
      } else if (tgt.name === 'externalEmail') {
        as.addEmail = tgt.value;
        as.addEmailVer = (as.addEmailVer || 0) + 1;
      } else if (tgt.name === 'note') as.addNote = tgt.value;
      else if (tgt.name === 'renameDefaultTo') as.renameDefaultTo = tgt.value;
      return;
    }
    const editForm = tgt.closest?.('form[data-action="save-acc-edit"]');
    if (editForm) {
      if (tgt.name === 'name') as.editName = tgt.value;
      else if (tgt.name === 'externalEmail') as.editEmail = tgt.value;
      else if (tgt.name === 'note') as.editNote = tgt.value;
      return;
    }
    const grForm = tgt.closest?.('form[data-action="submit-global-reset"]');
    if (grForm) {
      const gr = state.globalResetUi;
      if (tgt.name === 'customAt') gr.customAt = tgt.value;
      else if (tgt.name === 'note') gr.note = tgt.value;
    }
  });

  dom.settingsBody.addEventListener('change', async (e) => {
    const tgt = e.target;
    const action = tgt.dataset?.action;
    if (!action) return;

    if (action === 'set-refresh-sec') {
      const val = Number(tgt.value);
      state.config.refreshSec = Number.isFinite(val) ? val : 30;
      resetRefreshTimer();
      renderHeader();
      await saveConfigPatch({ refreshSec: state.config.refreshSec });
      return;
    }

    if (action === 'switcher-linux-restart') {
      state.accountSwitcher.linuxRestartServer = Boolean(tgt.checked);
      renderSettings();
      return;
    }

    if (action === 'toggle-switcher-auto-capture') {
      const enabled = Boolean(tgt.checked);
      state.config.switcherAutoCapture = enabled;
      renderSettings();
      await saveConfigPatch({ switcherAutoCapture: enabled });
      return;
    }

    if (action === 'toggle-module') {
      const mod = tgt.dataset.module;
      state.config.modules[mod] = tgt.checked;
      renderAll();
      await saveConfigPatch({ modules: { [mod]: tgt.checked } });
      refreshAll(true);
      return;
    }

    if (action === 'toggle-source') {
      const src = tgt.dataset.source;
      state.config.sources[src] = tgt.checked;
      renderHeader();
      await saveConfigPatch({ sources: { [src]: tgt.checked } });
      refreshAll(true);
      return;
    }

    if (action === 'toggle-acc-sync-desktop') {
      if (isReadOnlyMode()) return;
      const checked = Boolean(tgt.checked);
      const as = state.accSettings;
      as.busy = true;
      as.error = '';
      try {
        const nextSettings = await postJson('/api/accounts/settings', {
          syncDesktopAndCliTimeline: checked
        });
        if (state.accountsState) {
          state.accountsState.settings = nextSettings;
        }
        await fetchSwitchProposals({ silent: true });
        renderSwitchBanners();
      } catch (err) {
        as.error = err.message;
      } finally {
        as.busy = false;
        renderSettings();
      }
      return;
    }

    if (action === 'toggle-auto-sync') {
      if (isReadOnlyMode()) return;
      state.config.pricingAutoSync = tgt.checked;
      await saveConfigPatch({ pricingAutoSync: tgt.checked });
      return;
    }

    if (action === 'toggle-aq-enabled') {
      if (isReadOnlyMode()) return;
      const enabled = Boolean(tgt.checked);
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), enabled };
      state.autoQuota.msg = '';
      renderSettings();
      renderGrid();
      await saveConfigPatch({ autoQuota: { enabled } });
      if (enabled) fetchAutoQuotaStatus({ forceProbe: true });
      return;
    }

    if (action === 'toggle-quota-est-layer') {
      if (isReadOnlyMode()) return;
      const layer = tgt.dataset.layer;
      if (['useHistory', 'useCrossWindow', 'useCrossAccount', 'useTierPriors'].includes(layer)) {
        await updateQuotaEstimationSettings({ [layer]: Boolean(tgt.checked) });
      }
      return;
    }

    if (action === 'toggle-aq-include-5h') {
      if (isReadOnlyMode()) return;
      const include5h = Boolean(tgt.checked);
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), include5h };
      await saveConfigPatch({ autoQuota: { include5h } });
      fetchAutoQuotaStatus();
      return;
    }

    if (action === 'set-aq-min-turns') {
      if (isReadOnlyMode()) return;
      const v = Math.max(0, Math.min(10000, Math.round(Number(tgt.value) || 0)));
      tgt.value = String(v);
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), minTurns: v };
      await saveConfigPatch({ autoQuota: { minTurns: v } });
      fetchAutoQuotaStatus();
      return;
    }

    if (action === 'toggle-acc-auto-email' || action === 'toggle-acc-auto-fp') {
      if (isReadOnlyMode()) return;
      const checked = Boolean(tgt.checked);
      const field = action === 'toggle-acc-auto-email' ? 'autoApplyEmailSwitch' : 'autoApplyFingerprintSwitch';
      const as = state.accSettings;
      as.busy = true;
      as.error = '';
      renderSettings();
      try {
        const res = await postJson('/api/accounts/settings', { [field]: checked });
        if (state.accountsState) {
          state.accountsState.settings = res?.settings || {
            ...(state.accountsState.settings || {}),
            [field]: checked
          };
        }
      } catch (err) {
        as.error = err.message;
      } finally {
        as.busy = false;
        renderSettings();
        renderOnboardingBanner();
      }
      return;
    }

    if (action === 'toggle-aq-login-watcher') {
      if (isReadOnlyMode()) return;
      const loginWatcherEnabled = Boolean(tgt.checked);
      state.config.autoQuota = {
        ...DEFAULT_CONFIG.autoQuota,
        ...(state.config.autoQuota || {}),
        loginWatcherEnabled
      };
      renderSettings();
      await saveConfigPatch({ autoQuota: { loginWatcherEnabled } });
      fetchAutoQuotaStatus();
      renderOnboardingBanner();
      return;
    }

    if (action === 'toggle-aq-external-snapshot') {
      if (isReadOnlyMode()) return;
      const externalSnapshotEnabled = Boolean(tgt.checked);
      state.config.autoQuota = {
        ...DEFAULT_CONFIG.autoQuota,
        ...(state.config.autoQuota || {}),
        externalSnapshotEnabled
      };
      renderSettings();
      await saveConfigPatch({ autoQuota: { externalSnapshotEnabled } });
      fetchAutoQuotaStatus();
      return;
    }

    if (action === 'set-aq-min-spend-3p') {
      if (isReadOnlyMode()) return;
      const raw = Number(tgt.value);
      const v = Number.isFinite(raw) ? Math.max(0, Math.min(10000, Math.round(raw * 100) / 100)) : 0;
      tgt.value = String(v);
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), minSpendUsd3p: v };
      await saveConfigPatch({ autoQuota: { minSpendUsd3p: v } });
      fetchAutoQuotaStatus();
      return;
    }

    if (action === 'set-aq-min-spend') {
      if (isReadOnlyMode()) return;
      const raw = Number(tgt.value);
      const v = Number.isFinite(raw) ? Math.max(0, Math.min(10000, Math.round(raw * 100) / 100)) : 0;
      tgt.value = String(v);
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), minSpendUsd: v };
      await saveConfigPatch({ autoQuota: { minSpendUsd: v } });
      fetchAutoQuotaStatus();
      return;
    }

    if (action === 'set-aq-cli-path') {
      if (isReadOnlyMode()) return;
      const cliPath = String(tgt.value || '').trim().slice(0, 320);
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), cliPath };
      await saveConfigPatch({ autoQuota: { cliPath } });
      fetchAutoQuotaStatus({ forceProbe: true });
      return;
    }

    if (action === 'change-acc-merge-to') {
      state.accSettings.mergeToId = tgt.value;
      return;
    }

    if (action === 'change-acc-merge-anchor') {
      state.accSettings.mergeAnchorAction = tgt.value === 'delete' ? 'delete' : 'reassign';
      return;
    }

    if (action === 'set-auto-mini-enabled') {
      const checked = Boolean(tgt.checked);
      schedulePersistUiState({ autoMiniEnabled: checked });
      if (!checked) {
        state.narrowForcedStandard = false;
        state.autoCollapsedActive = false;
      }
      evaluateViewportWidth();
      renderAll();
      return;
    }

    if (action === 'set-auto-mini-px') {
      const n = Number(tgt.value);
      const clamped = Number.isFinite(n) ? Math.max(200, Math.min(480, Math.round(n))) : 310;
      tgt.value = String(clamped);
      schedulePersistUiState({ autoMiniBelowPx: clamped });
      evaluateViewportWidth();
      renderAll();
      return;
    }

    if (action === 'set-auto-expand-enabled') {
      const checked = Boolean(tgt.checked);
      schedulePersistUiState({ autoExpandEnabled: checked });
      if (!checked) {
        state.wideAutoExpandedStandard = false;
      }
      evaluateViewportWidth();
      renderAll();
      return;
    }

    if (action === 'set-auto-expand-px') {
      const n = Number(tgt.value);
      const clamped = Number.isFinite(n) ? Math.max(240, Math.min(800, Math.round(n))) : 320;
      tgt.value = String(clamped);
      schedulePersistUiState({ autoExpandAbovePx: clamped });
      evaluateViewportWidth();
      renderAll();
      return;
    }

    if (action === 'set-auto-two-col-enabled') {
      const checked = Boolean(tgt.checked);
      state.query.layout = null;
      if (isReadOnlyMode()) {
        state.localLayoutOverride.enabled = checked;
      } else {
        state.localLayoutOverride.enabled = null;
        schedulePersistUiState({ autoTwoColEnabled: checked });
      }
      syncStandardLayoutState();
      renderAll();
      return;
    }

    if (action === 'set-auto-two-col-px') {
      const curPrefs = getEffectiveTwoColPrefs();
      const clamped = clampAutoTwoColAbovePx(tgt.value, curPrefs.abovePx);
      tgt.value = String(clamped);
      if (isReadOnlyMode()) {
        state.localLayoutOverride.abovePx = clamped;
      } else {
        state.localLayoutOverride.abovePx = null;
        schedulePersistUiState({ autoTwoColAbovePx: clamped });
      }
      syncStandardLayoutState();
      renderAll();
      return;
    }

    if (action === 'companion-toggle-enabled') {
      if (isReadOnlyMode()) return;
      const rawPort = Number(state.popout.portDraft);
      const port = Number.isFinite(rawPort) ? Math.max(1024, Math.min(65535, Math.round(rawPort))) : 19415;
      await saveCompanionConfig({
        enabled: Boolean(tgt.checked),
        port,
        readOnly: Boolean(state.popout.readOnlyDraft),
      });
      return;
    }

    if (action === 'companion-toggle-ro') {
      if (isReadOnlyMode()) return;
      state.popout.readOnlyDraft = Boolean(tgt.checked);
      if (state.popout.data?.enabled) {
        await saveCompanionConfig({ readOnly: state.popout.readOnlyDraft });
      } else {
        renderSettings();
      }
      return;
    }
  });

  dom.settingsBody.addEventListener('submit', async (e) => {
    const form = e.target.closest('form[data-action]');
    if (!form) return;
    const formAction = form.dataset.action;

    if (formAction === 'cli-wizard-submit-code') {
      e.preventDefault();
      if (isReadOnlyMode()) return;
      const input = form.querySelector('#cli-wizard-code-input');
      const code = input ? String(input.value || '') : '';
      if (input) input.value = '';
      await submitCliWizardCode(code);
      return;
    }

    if (formAction === 'submit-global-reset') {
      e.preventDefault();
      if (isReadOnlyMode()) return;
      const gr = state.globalResetUi;
      if (gr.busy) return;
      const fd = new FormData(form);
      const note = String(fd.get('note') || gr.note || '').trim();
      let resetAt;
      if (gr.timeMode === 'custom') {
        const raw = String(fd.get('customAt') || gr.customAt || '').trim();
        const ts = Date.parse(raw);
        if (!raw || !Number.isFinite(ts) || ts <= 0) {
          gr.error = t('globalReset.invalidTime');
          renderSettings();
          return;
        }
        if (ts > Date.now() + 60_000) {
          gr.error = t('globalReset.futureTime');
          renderSettings();
          return;
        }
        resetAt = Math.round(ts);
      }
      gr.busy = true;
      gr.error = '';
      gr.msg = '';
      renderSettings();
      try {
        await postJson('/api/quota/global-resets', {
          resetAt,
          pools: gr.pool === 'all' ? ['gemini', '3p'] : [gr.pool],
          windows: ['7d', '5h'],
          note,
          viewAccountId: state.accountId || 'all'
        });
        gr.formOpen = false;
        if (state.settingsOpen && !state.quotaDetails.resets) void loadQuotaDetail('resets');
        gr.note = '';
        gr.timeMode = 'now';
        gr.customAt = '';
        gr.msg = t('globalReset.savedMsg');
        renderGrid();
      } catch (err) {
        gr.error = err.message;
      } finally {
        gr.busy = false;
        renderSettings();
      }
      return;
    }

    if (formAction === 'create-account') {
      e.preventDefault();
      if (isReadOnlyMode()) return;
      const as = state.accSettings;
      const fd = new FormData(form);
      const name = String(fd.get('name') || '').trim();
      if (!name) {
        as.error = t('accounts.errNameRequired');
        renderSettings();
        return;
      }
      const note = String(fd.get('note') || '').trim();
      const externalEmail = String(fd.get('externalEmail') || as.addEmail || '').trim();
      const tier = as.addTier || 'unknown';
      const renameDefaultTo = String(fd.get('renameDefaultTo') || '').trim();
      as.adding = true;
      as.error = '';
      as.msg = '';
      renderSettings();
      try {
        const res = await postJson('/api/accounts', {
          name,
          color: as.addColor,
          note,
          externalEmail,
          tier,
          renameDefaultTo: renameDefaultTo || undefined
        });
        if (res.state) {
          state.accountsState = res.state;
          reconcileSelectedAccount();
        }
        as.addSessionSeq = (as.addSessionSeq || 0) + 1;
        as.pendingReprobe = null;
        as.addOpen = false;
        as.addName = '';
        as.addEmail = '';
        as.addTier = 'unknown';
        as.addNote = '';
        as.renameDefaultTo = '';
        as.addColor = pickUnusedAccountColor();
        as.msg = t('accounts.savedMsg');
        renderAll();
        await refreshAll(true);
      } catch (err) {
        as.error = err.message;
      } finally {
        as.adding = false;
        renderSettings();
      }
      return;
    }

    if (formAction === 'save-acc-edit') {
      e.preventDefault();
      if (isReadOnlyMode()) return;
      const id = form.dataset.id;
      const as = state.accSettings;
      const fd = new FormData(form);
      const name = String(fd.get('name') || '').trim();
      if (!name) {
        as.error = t('accounts.errNameRequired');
        renderSettings();
        return;
      }
      const note = String(fd.get('note') || '').trim();
      const externalEmail = String(fd.get('externalEmail') || '').trim();
      const tier = as.editTier || 'unknown';
      as.busy = true;
      as.error = '';
      as.msg = '';
      renderSettings();
      try {
        const res = await postJson('/api/accounts/update', {
          id,
          name,
          color: as.editColor,
          note,
          externalEmail,
          tier
        });
        if (res.state) {
          state.accountsState = res.state;
          reconcileSelectedAccount();
        }
        as.editingId = null;
        as.msg = t('accounts.savedMsg');
        renderAll();
        await refreshAll(true);
      } catch (err) {
        as.error = err.message;
      } finally {
        as.busy = false;
        renderSettings();
      }
      return;
    }

    if (formAction === 'confirm-acc-merge') {
      e.preventDefault();
      if (isReadOnlyMode()) return;
      const fromId = form.dataset.fromId;
      const as = state.accSettings;
      const fd = new FormData(form);
      const toId = String(fd.get('toId') || as.mergeToId || '').trim();
      const anchorAction = String(fd.get('anchorAction') || as.mergeAnchorAction) === 'delete' ? 'delete' : 'reassign';
      if (!fromId || !toId) return;
      as.busy = true;
      as.error = '';
      as.msg = '';
      renderSettings();
      try {
        const res = await postJson('/api/accounts/merge', { fromId, toId, anchorAction });
        if (res.config) {
          normalizeConfigPayload(res.config);
        }
        if (res.state) {
          state.accountsState = res.state;
          reconcileSelectedAccount();
        }
        as.mergingId = null;
        as.msg = t('accounts.savedMsg');
        renderAll();
        await refreshAll(true);
      } catch (err) {
        as.error = err.message;
      } finally {
        as.busy = false;
        renderSettings();
      }
      return;
    }

    if (formAction !== 'save-price-override') return;
    e.preventDefault();
    if (isReadOnlyMode()) return;
    const id = form.dataset.id;
    const fd = new FormData(form);
    const toNumOrNull = (v) => {
      const s = String(v ?? '').trim();
      if (!s) return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    const override = {
      inputPer1m: toNumOrNull(fd.get('inputPer1m')),
      outputPer1m: toNumOrNull(fd.get('outputPer1m')),
      cacheReadPer1m: toNumOrNull(fd.get('cacheReadPer1m')),
      longContextThreshold: toNumOrNull(fd.get('longContextThreshold')),
      inputAbovePer1m: toNumOrNull(fd.get('inputAbovePer1m')),
      outputAbovePer1m: toNumOrNull(fd.get('outputAbovePer1m')),
      cacheReadAbovePer1m: toNumOrNull(fd.get('cacheReadAbovePer1m'))
    };
    try {
      const payload = {
        canonicalId: id,
        override
      };
      if (typeof state.pricing.editingVersion === 'string') {
        payload.expectedVersion = state.pricing.editingVersion;
      }
      state.pricing.data = await postJson('/api/pricing/overrides', payload);
      const notices = state.analytics?.modelCost?.pricingNotices;
      if (notices) {
        for (const kind of ['autoMerged', 'unpriced']) {
          notices[kind] = notices[kind].filter((item) => item.canonicalId !== id);
        }
        renderGrid();
      }
      state.pricing.editingId = null;
      state.pricing.draft = null;
      state.pricing.editingVersion = null;
      renderSettings();
      refreshAll(true);
    } catch (err) {
      if (err?.status === 409) {
        await loadPricingList();
        state.pricing.editingId = null;
        state.pricing.draft = null;
        state.pricing.editingVersion = null;
      }
      state.pricing.syncMsg = t('settings.saveFail', { msg: err.message });
      renderSettings();
    }
  });

  // =========================================================================
  // 20. XSS-Safe Tooltip, Rich Matrix Popover, .help-tip & Resize Listeners
  // =========================================================================
  function resolveObsCellData(modelIdx, bucketKey) {
    const matrix = state.analytics?.cacheObservatory?.matrix;
    if (!Array.isArray(matrix)) return null;
    const row = matrix[Number(modelIdx)];
    if (!row) return null;
    if (bucketKey === '__total__') {
      return { row, entry: row, isTotal: true, bucketKey: '__total__' };
    }
    const b = (Array.isArray(row.buckets) ? row.buckets : []).find((x) => x.key === bucketKey);
    if (!b || num(b.total, 0) <= 0) return null;
    return { row, entry: b, isTotal: false, bucketKey };
  }

  function buildObsPopoverHtml(info, pinned) {
    const { row, entry, isTotal, bucketKey } = info;
    const { primary, subs } = getObsMatrixPrefs();
    const tagFor = (metricId) => {
      if (metricId === primary) {
        return `<span class="obs-pop-tag primary">${esc(t('obs.matrixPrimaryTag'))}</span>`;
      }
      if (subs.includes(metricId)) {
        return `<span class="obs-pop-tag sub">${esc(t('obs.matrixSubTag'))}</span>`;
      }
      return '';
    };

    const totalTurns = isTotal ? num(entry.followUpTurns, 0) : num(entry.total, 0);
    const hits = num(entry.hits, 0);
    const keepStr = entry.hitRate != null ? `${fmtPct(entry.hitRate, 1)} (${hits}/${totalTurns})` : '—';
    const weightedStr = entry.weightedHitRatio != null ? fmtPct(entry.weightedHitRatio, 1) : '—';
    const turnAvgSub = entry.avgHitRatio != null
      ? ` <span class="obs-pop-muted">(${esc(t('obs.popTurnAvgSub', { pct: fmtPct(entry.avgHitRatio, 1) }))})</span>`
      : '';

    const fullMiss = num(entry.unexpectedFullMisses, 0);
    const cuts = num(entry.boundaryCuts, 0);
    const bounces = num(entry.bounceBacks, 0);
    const anomParts = [];
    if (fullMiss > 0) anomParts.push(t('obs.popAnomFullMiss', { n: fullMiss }));
    if (cuts > 0) anomParts.push(t('obs.popAnomBoundary', { n: cuts }));
    if (bounces > 0) anomParts.push(t('obs.popAnomBounce', { n: bounces }));
    const anomHtml = anomParts.length > 0
      ? `<span class="obs-pop-val ${fullMiss > 0 ? 'bad' : 'warn'}">${esc(anomParts.join(' · '))}</span>`
      : `<span class="obs-pop-val ok">${esc(t('obs.popAnomNone'))}</span>`;

    const avgCostStr = fmtUsd(entry.avgCostUsd);
    const totalCostStr = fmtUsd(entry.costUsd);
    const penTotal = num(entry.missPenaltyUsd, 0);
    const penAvg = num(entry.avgMissPenaltyUsd, 0);
    const penStr = penTotal > 0
      ? `${fmtUsd(penTotal)} <span class="obs-pop-muted">(${esc(t('obs.popPerTurn', { usd: fmtUsd(penAvg) }))})</span>`
      : '$0.00';
    const savedStr = fmtUsd(entry.cacheSavedUsd);
    const avgCtxStr = fmtTokens(entry.avgContextTokens);
    const crVsInStr = `${fmtTokens(entry.cacheReadSum)} / ${fmtTokens(entry.totalInSum)}`;
    const wastedTok = num(entry.wastedTokens, 0);
    const unbucketed = isTotal ? num(row.unbucketedTurns, 0) : 0;
    const scopeLabel = isTotal ? t('obs.colTotal') : bucketKey;

    return `
      <div class="obs-pop-head">
        <div class="obs-pop-title-wrap">
          <span class="obs-pop-model truncate">${esc(row.displayName || row.canonicalId)}</span>
          <span class="obs-pop-sep">·</span>
          <span class="obs-pop-bucket mono">${esc(scopeLabel)}</span>
        </div>
        <div class="obs-pop-head-right">
          <span class="obs-pop-turns num">${esc(t('obs.popTurns', { n: totalTurns }))}${tagFor('turns')}</span>
          ${pinned ? `<button type="button" class="obs-pop-close" data-obs-pop-close="1" aria-label="${esc(t('obs.popClose'))}">×</button>` : ''}
        </div>
      </div>
      <div class="obs-pop-group">
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popWeightedHit'))}${tagFor('weightedHit')}</span>
          <span class="obs-pop-val mono">${esc(weightedStr)}${turnAvgSub}</span>
        </div>
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popKeepRate'))}${tagFor('keepRate')}</span>
          <span class="obs-pop-val mono">${esc(keepStr)}</span>
        </div>
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popAnomalies'))}</span>
          ${anomHtml}
        </div>
      </div>
      <div class="obs-pop-group">
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popAvgCost'))}${tagFor('avgCost')}</span>
          <span class="obs-pop-val mono">${esc(avgCostStr)}</span>
        </div>
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popTotalCost'))}${tagFor('totalCost')}</span>
          <span class="obs-pop-val mono">${esc(totalCostStr)}</span>
        </div>
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popMissPenalty'))}${tagFor('missPenalty')}</span>
          <span class="obs-pop-val mono ${penTotal > 0 ? 'bad' : ''}">${penStr}</span>
        </div>
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popCacheSaved'))}</span>
          <span class="obs-pop-val mono ok">${esc(savedStr)}</span>
        </div>
      </div>
      <div class="obs-pop-group">
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popAvgCtx'))}</span>
          <span class="obs-pop-val mono">${esc(avgCtxStr)}</span>
        </div>
        <div class="obs-pop-row">
          <span class="obs-pop-lbl">${esc(t('obs.popCacheVsIn'))}</span>
          <span class="obs-pop-val mono">${esc(crVsInStr)}</span>
        </div>
        ${
          wastedTok > 0
            ? `<div class="obs-pop-row">
                <span class="obs-pop-lbl">${esc(t('obs.popWastedTok'))}</span>
                <span class="obs-pop-val mono bad">${esc(fmtTokens(wastedTok))}</span>
              </div>`
            : ''
        }
      </div>
      ${unbucketed > 0 ? `<div class="obs-pop-foot">${esc(t('obs.popUnbucketed', { n: unbucketed }))}</div>` : ''}
      ${!pinned ? `<div class="obs-pop-foot">${esc(t('obs.popPinHint'))}</div>` : ''}
    `;
  }

  function positionObsPopover(anchorEl) {
    if (!anchorEl || !dom.obsCellPopover) return;
    const pad = 10;
    const aRect = anchorEl.getBoundingClientRect();
    const pRect = dom.obsCellPopover.getBoundingClientRect();
    let x = aRect.left + aRect.width / 2 - pRect.width / 2;
    let y = aRect.top - pRect.height - 8;
    if (y < pad) {
      y = aRect.bottom + 8;
    }
    if (y + pRect.height > window.innerHeight - pad) {
      y = Math.max(pad, window.innerHeight - pRect.height - pad);
    }
    if (x + pRect.width > window.innerWidth - pad) {
      x = window.innerWidth - pRect.width - pad;
    }
    if (x < pad) x = pad;
    dom.obsCellPopover.style.left = `${Math.round(x)}px`;
    dom.obsCellPopover.style.top = `${Math.round(y)}px`;
  }

  function showObsCellPopover(cellEl, pinned) {
    if (!cellEl || !dom.obsCellPopover) return;
    const modelIdx = Number(cellEl.dataset.modelIdx);
    const bucketKey = cellEl.dataset.bucketKey;
    const info = resolveObsCellData(modelIdx, bucketKey);
    if (!info) return;
    dom.obsCellPopover.innerHTML = buildObsPopoverHtml(info, pinned);
    dom.obsCellPopover.classList.toggle('is-pinned', Boolean(pinned));
    dom.obsCellPopover.classList.remove('hidden');
    positionObsPopover(cellEl);
  }

  function hideObsCellPopover() {
    if (!dom.obsCellPopover) return;
    dom.obsCellPopover.classList.add('hidden');
    dom.obsCellPopover.classList.remove('is-pinned');
  }

  function dismissObsCellPopover() {
    if (state.obsPinnedCell) {
      const prev = dom.modulesGrid.querySelector('.heat-cell.is-pinned');
      if (prev) prev.classList.remove('is-pinned');
      state.obsPinnedCell = null;
    }
    hideObsCellPopover();
  }

  function syncPinnedObsPopover() {
    if (!state.obsPinnedCell) {
      hideObsCellPopover();
      return;
    }
    const { modelIdx, bucketKey } = state.obsPinnedCell;
    const cellEl = dom.modulesGrid.querySelector(
      `[data-obs-cell="1"][data-model-idx="${modelIdx}"][data-bucket-key="${CSS.escape(bucketKey)}"]`
    );
    if (!cellEl) {
      state.obsPinnedCell = null;
      hideObsCellPopover();
      return;
    }
    showObsCellPopover(cellEl, true);
  }

  function positionQuotaDetailPopover(anchorEl) {
    if (!anchorEl || !dom.quotaDetailPopover) return;
    const pad = 10;
    const aRect = anchorEl.getBoundingClientRect();
    const pRect = dom.quotaDetailPopover.getBoundingClientRect();
    let x = aRect.right - pRect.width;
    let y = aRect.bottom + 6;
    if (y + pRect.height > window.innerHeight - pad) {
      y = aRect.top - pRect.height - 6;
    }
    if (y < pad) {
      y = Math.max(pad, window.innerHeight - pRect.height - pad);
    }
    if (x + pRect.width > window.innerWidth - pad) {
      x = window.innerWidth - pRect.width - pad;
    }
    if (x < pad) x = pad;
    dom.quotaDetailPopover.style.left = `${Math.round(x)}px`;
    dom.quotaDetailPopover.style.top = `${Math.round(y)}px`;
  }

  function showQuotaDetailPopover(btnEl, pinned) {
    if (!btnEl || !dom.quotaDetailPopover) return;
    const pool = btnEl.dataset.quotaInfoPool;
    if (!pool) return;
    const html = buildQuotaDetailPopoverHtml(pool, pinned);
    if (!html) return;
    hideTooltip();
    dom.quotaDetailPopover.innerHTML = html;
    dom.quotaDetailPopover.classList.toggle('is-pinned', Boolean(pinned));
    dom.quotaDetailPopover.classList.remove('hidden');
    positionQuotaDetailPopover(btnEl);
  }

  function hideQuotaDetailPopover() {
    if (!dom.quotaDetailPopover) return;
    dom.quotaDetailPopover.classList.add('hidden');
    dom.quotaDetailPopover.classList.remove('is-pinned');
  }

  function dismissQuotaDetailPopover() {
    if (state.quotaPinnedPool) {
      const prev = dom.modulesGrid.querySelector('.quota-info-btn.active');
      if (prev) {
        prev.classList.remove('active');
        prev.setAttribute('aria-expanded', 'false');
      }
      state.quotaPinnedPool = null;
    }
    hideQuotaDetailPopover();
  }

  function syncPinnedQuotaPopover() {
    if (!state.quotaPinnedPool) {
      hideQuotaDetailPopover();
      return;
    }
    const btnEl = dom.modulesGrid.querySelector(
      `[data-quota-info-pool="${CSS.escape(state.quotaPinnedPool)}"]`
    );
    if (!btnEl) {
      state.quotaPinnedPool = null;
      hideQuotaDetailPopover();
      return;
    }
    btnEl.classList.add('active');
    btnEl.setAttribute('aria-expanded', 'true');
    showQuotaDetailPopover(btnEl, true);
  }

  function repositionPinnedQuotaPopover() {
    if (!state.quotaPinnedPool || !dom.quotaDetailPopover) return;
    if (dom.quotaDetailPopover.classList.contains('hidden')) return;
    const btnEl = dom.modulesGrid.querySelector(
      `[data-quota-info-pool="${CSS.escape(state.quotaPinnedPool)}"]`
    );
    if (!btnEl) {
      dismissQuotaDetailPopover();
      return;
    }
    positionQuotaDetailPopover(btnEl);
  }

  function positionTooltip(clientX, clientY) {
    const pad = 10;
    // Reset to origin before measuring so a previous right-edge `left` cannot squeeze
    // the shrink-to-fit box into narrow wrapped lines and cause incremental leftward drift.
    dom.chartTooltip.style.left = '0px';
    dom.chartTooltip.style.top = '0px';
    const rect = dom.chartTooltip.getBoundingClientRect();
    let x = clientX + 12;
    let y = clientY - rect.height - 10;
    if (x + rect.width > window.innerWidth - pad) x = window.innerWidth - rect.width - pad;
    if (x < pad) x = pad;
    if (y < pad) y = Math.min(window.innerHeight - rect.height - pad, clientY + 16);
    if (y < pad) y = pad;
    dom.chartTooltip.style.left = `${Math.round(x)}px`;
    dom.chartTooltip.style.top = `${Math.round(y)}px`;
  }

  function showTooltip(target, clientX, clientY) {
    const raw = target?.dataset?.tip;
    if (!raw) return;
    dom.chartTooltip.innerHTML = esc(raw).replace(/\n/g, '<br>');
    dom.chartTooltip.classList.remove('hidden');
    positionTooltip(clientX, clientY);
  }

  function showTooltipAtElement(target) {
    const raw = target?.dataset?.tip;
    if (!raw || !target.getBoundingClientRect) return;
    const r = target.getBoundingClientRect();
    showTooltip(target, r.left + r.width / 2, r.top);
  }

  function hideTooltip() {
    dom.chartTooltip.classList.add('hidden');
  }

  function dismissHelpPin() {
    if (state.pinnedHelpEl) {
      state.pinnedHelpEl.classList.remove('active');
      state.pinnedHelpEl = null;
    }
    hideTooltip();
  }

  document.addEventListener('pointerover', (e) => {
    const quotaBtn = e.target.closest?.('[data-quota-info-pool]');
    if (quotaBtn) {
      if (!state.quotaPinnedPool) {
        showQuotaDetailPopover(quotaBtn, false);
      }
      return;
    }
    const obsCell = e.target.closest?.('[data-obs-cell="1"]');
    if (obsCell) {
      if (!state.obsPinnedCell && !state.obsMetricMenuOpen && !state.obsGapMenuOpen) {
        showObsCellPopover(obsCell, false);
      }
      return;
    }
    const tipEl = e.target.closest?.('[data-tip]');
    if (!tipEl) return;
    if (state.quotaPinnedPool && tipEl.closest?.('.quota-pool-card')) return;
    if (tipEl.classList.contains('help-tip') || tipEl.dataset.tipAnchor === '1') {
      if (e.relatedTarget?.closest?.('[data-tip]') === tipEl && !dom.chartTooltip.classList.contains('hidden')) {
        return;
      }
      showTooltipAtElement(tipEl);
    } else {
      showTooltip(tipEl, e.clientX, e.clientY);
    }
  });

  document.addEventListener('pointermove', (e) => {
    const tipEl = e.target.closest?.('[data-tip]');
    if (!tipEl) {
      if (!state.pinnedHelpEl) hideTooltip();
      return;
    }
    if (!tipEl.classList.contains('help-tip') && tipEl.dataset.tipAnchor !== '1') {
      showTooltip(tipEl, e.clientX, e.clientY);
    }
  });

  document.addEventListener('pointerout', (e) => {
    const fromQuota = e.target.closest?.('[data-quota-info-pool]');
    if (fromQuota) {
      const toQuota = e.relatedTarget?.closest?.('[data-quota-info-pool]');
      if (!toQuota && !state.quotaPinnedPool) {
        hideQuotaDetailPopover();
      }
    }
    const fromObs = e.target.closest?.('[data-obs-cell="1"]');
    if (fromObs) {
      const toObs = e.relatedTarget?.closest?.('[data-obs-cell="1"]');
      if (!toObs && !state.obsPinnedCell) {
        hideObsCellPopover();
      }
    }
    const fromTip = e.target.closest?.('[data-tip]');
    if (!fromTip) return;
    const toTip = e.relatedTarget?.closest?.('[data-tip]');
    if (!toTip) {
      if (state.pinnedHelpEl && document.contains(state.pinnedHelpEl)) {
        showTooltipAtElement(state.pinnedHelpEl);
      } else {
        dismissHelpPin();
      }
    }
  });

  document.addEventListener('focusin', (e) => {
    const tipEl = e.target.closest?.('.help-tip[data-tip]');
    if (tipEl) showTooltipAtElement(tipEl);
  });

  document.addEventListener('focusout', (e) => {
    const tipEl = e.target.closest?.('.help-tip[data-tip]');
    if (tipEl && state.pinnedHelpEl !== tipEl) {
      if (state.pinnedHelpEl && document.contains(state.pinnedHelpEl)) {
        showTooltipAtElement(state.pinnedHelpEl);
      } else {
        hideTooltip();
      }
    }
  });

  document.addEventListener('click', (e) => {
    if (e.target.closest?.('[data-quota-pop-close="1"]')) {
      e.preventDefault();
      e.stopPropagation();
      dismissQuotaDetailPopover();
      return;
    }

    const quotaBtn = e.target.closest?.('[data-quota-info-pool]');
    if (quotaBtn) {
      e.preventDefault();
      e.stopPropagation();
      const pool = quotaBtn.dataset.quotaInfoPool;
      if (state.quotaPinnedPool === pool) {
        dismissQuotaDetailPopover();
      } else {
        dismissObsCellPopover();
        dismissHelpPin();
        const prev = dom.modulesGrid.querySelector('.quota-info-btn.active');
        if (prev) {
          prev.classList.remove('active');
          prev.setAttribute('aria-expanded', 'false');
        }
        state.quotaPinnedPool = pool;
        quotaBtn.classList.add('active');
        quotaBtn.setAttribute('aria-expanded', 'true');
        showQuotaDetailPopover(quotaBtn, true);
      }
      return;
    }

    if (state.quotaPinnedPool && !e.target.closest?.('#quota-detail-popover')) {
      dismissQuotaDetailPopover();
    }

    if (e.target.closest?.('[data-obs-pop-close="1"]')) {
      e.preventDefault();
      e.stopPropagation();
      dismissObsCellPopover();
      return;
    }

    const obsCell = e.target.closest?.('[data-obs-cell="1"]');
    if (obsCell) {
      e.preventDefault();
      e.stopPropagation();
      if (state.obsMetricMenuOpen || state.obsGapMenuOpen) {
        state.obsMetricMenuOpen = false;
        state.obsGapMenuOpen = false;
        renderGrid();
      }
      const mIdx = Number(obsCell.dataset.modelIdx);
      const bk = obsCell.dataset.bucketKey;
      const same =
        state.obsPinnedCell &&
        state.obsPinnedCell.modelIdx === mIdx &&
        state.obsPinnedCell.bucketKey === bk;
      if (same) {
        dismissObsCellPopover();
      } else {
        const prev = dom.modulesGrid.querySelector('.heat-cell.is-pinned');
        if (prev) prev.classList.remove('is-pinned');
        state.obsPinnedCell = { modelIdx: mIdx, bucketKey: bk };
        const freshCell = dom.modulesGrid.querySelector(
          `[data-obs-cell="1"][data-model-idx="${mIdx}"][data-bucket-key="${CSS.escape(bk)}"]`
        );
        if (freshCell) {
          freshCell.classList.add('is-pinned');
          showObsCellPopover(freshCell, true);
        }
      }
      return;
    }

    if (state.obsPinnedCell && !e.target.closest?.('#obs-cell-popover')) {
      dismissObsCellPopover();
    }

    if ((state.obsMetricMenuOpen || state.obsGapMenuOpen) && !e.target.closest?.('.obs-matrix-ctrls')) {
      state.obsMetricMenuOpen = false;
      state.obsGapMenuOpen = false;
      renderGrid();
    }

    if (
      state.update.popoverOpen &&
      !e.target.closest?.('#update-popover') &&
      !e.target.closest?.('#btn-update-pill')
    ) {
      state.update.popoverOpen = false;
      renderUpdateUI();
    }

    if (
      state.accSwitchOpen &&
      !e.target.closest?.('#account-switch-popover') &&
      !e.target.closest?.('#btn-account-switch') &&
      !e.target.closest?.('[data-action="open-acc-switch-from-settings"]') &&
      !e.target.closest?.('[data-action="notice-edit-time"]')
    ) {
      state.accSwitchOpen = false;
      renderAccountSwitchPopover();
    }

    if (
      state.accFilterOpen &&
      !e.target.closest?.('#account-filter-menu') &&
      !e.target.closest?.('#btn-account-filter')
    ) {
      state.accFilterOpen = false;
      renderAccountFilterMenu();
    }

    if (state.openDropdown && !e.target.closest?.('.req-dd-wrap')) {
      closeCustomDropdown();
    }

    const helpBtn = e.target.closest?.('.help-tip[data-tip]');
    if (helpBtn) {
      e.preventDefault();
      e.stopPropagation();
      if (state.pinnedHelpEl === helpBtn) {
        dismissHelpPin();
      } else {
        if (state.pinnedHelpEl) state.pinnedHelpEl.classList.remove('active');
        state.pinnedHelpEl = helpBtn;
        helpBtn.classList.add('active');
        showTooltipAtElement(helpBtn);
      }
      return;
    }
    if (state.pinnedHelpEl) {
      dismissHelpPin();
    }
  });

  if (dom.btnUpdatePill) {
    dom.btnUpdatePill.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dismissObsCellPopover();
      dismissQuotaDetailPopover();
      closeCustomDropdown();
      state.update.popoverOpen = !state.update.popoverOpen;
      renderUpdateUI();
    });
  }

  if (dom.updatePopover) {
    dom.updatePopover.addEventListener('click', async (e) => {
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      if (action === 'close-update-popover') {
        state.update.popoverOpen = false;
        renderUpdateUI();
        return;
      }
      if (action === 'apply-update') {
        await triggerUpdateApply();
        return;
      }
      if (action === 'dismiss-update') {
        const ver = actionEl.dataset.ver || '';
        state.config.dismissedUpdateVersion = ver;
        state.update.popoverOpen = false;
        renderUpdateUI();
        await saveConfigPatch({ dismissedUpdateVersion: ver });
        return;
      }
      if (action === 'copy-update-cmd') {
        const cmd = 'git -C ~/.gemini/config/plugins/agy-lens pull --ff-only';
        const ok = await copyTextWithFallback(cmd);
        state.update.copyStatus = ok ? 'copied' : 'failed';
        renderUpdateUI();
        setTimeout(() => {
          state.update.copyStatus = '';
          renderUpdateUI();
        }, 2000);
        return;
      }
    });
  }

  if (dom.updateBanner) {
    dom.updateBanner.addEventListener('click', async (e) => {
      const actionEl = e.target.closest?.('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      if (action === 'reload-page') {
        window.location.reload();
        return;
      }
      if (action === 'ack-just-updated') {
        if (state.update.data) state.update.data.justUpdated = null;
        renderUpdateUI();
        if (isReadOnlyMode()) return;
        try {
          await postJson('/api/update/ack-updated', {});
        } catch {}
        return;
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.accountSwitcher?.installModalOpen) {
        closeSwitcherInstallModal();
        return;
      }
      if (state.onboarding?.open) {
        closeOnboardingModal();
        return;
      }
      if (state.popout.open) {
        closePopoutModal();
        return;
      }
      if (state.miniCustomizeOpen) {
        state.miniCustomizeOpen = false;
        renderMiniView();
        return;
      }
      if (state.proposalModal.open) {
        closeProposalModal();
        return;
      }
      if (state.quotaPinnedPool) dismissQuotaDetailPopover();
      if (state.obsPinnedCell) dismissObsCellPopover();
      if (state.obsMetricMenuOpen || state.obsGapMenuOpen) {
        state.obsMetricMenuOpen = false;
        state.obsGapMenuOpen = false;
        renderGrid();
      }
      if (state.update.popoverOpen) {
        state.update.popoverOpen = false;
        renderUpdateUI();
      }
      if (state.accSwitchOpen) {
        state.accSwitchOpen = false;
        renderAccountSwitchPopover();
      }
      if (state.accFilterOpen) {
        state.accFilterOpen = false;
        renderAccountFilterMenu();
      }
      if (state.openDropdown) {
        closeCustomDropdown();
      }
      return;
    }
    if (e.key === 'Enter' && e.target?.matches?.('[data-obs-gap-input="1"]')) {
      e.preventDefault();
      const addBtn = dom.modulesGrid.querySelector('[data-action="add-obs-gap-custom"]');
      if (addBtn) addBtn.click();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      const obsCell = e.target.closest?.('[data-obs-cell="1"]');
      if (obsCell) {
        e.preventDefault();
        obsCell.click();
      }
    }
  });

  function measureEffectiveViewportWidth(measuredAppW = 0) {
    const appW = Number(measuredAppW) > 0 ? Number(measuredAppW) : Number(dom.app?.clientWidth) || 0;
    const winW = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? Number(window.innerWidth) : 0;
    if (appW > 0 && winW > 0) return Math.round(Math.min(appW, winW));
    return Math.round(appW || winW || 0);
  }

  function evaluateViewportWidth(measuredAppW = 0) {
    const nextW = measureEffectiveViewportWidth(measuredAppW);
    if (!nextW) return;
    const wasMini = isMiniModeActive();
    const prevTwoCol = state.twoColActive;
    const prevSingleTier = state.singleColWidthTier;
    const prevTwoColUltra = state.twoColUltraWide;
    const prevCalCols = state.calFitCols || 0;
    const prevW = state.viewportWidth || 0;
    state.viewportWidth = nextW;

    // Live-update any visible viewport-width readouts in Settings / Mini Customize without full re-render.
    try {
      const badges = document.querySelectorAll('[data-live-viewport-width]');
      for (const b of badges) {
        b.textContent = `${nextW}px`;
      }
    } catch {
      // ignore
    }

    const autoCollapseOn = Boolean(state.uiState?.autoMiniEnabled ?? true);
    const collapsePx = Math.max(200, Math.min(480, Math.round(Number(state.uiState?.autoMiniBelowPx ?? 310))));
    const autoExpandOn = Boolean(state.uiState?.autoExpandEnabled ?? true);
    const expandPx = Math.max(collapsePx, Math.min(800, Math.round(Number(state.uiState?.autoExpandAbovePx ?? 320))));

    const isGrowing = prevW > 0 && nextW > prevW;
    const keepStandardAtSharedBoundary =
      collapsePx === expandPx && nextW === collapsePx && (isGrowing || (nextW === prevW && !wasMini));
    if (nextW > collapsePx) {
      state.narrowForcedStandard = false;
    }
    // Shrinking to or below collapse threshold triggers auto-collapse to Mini
    if (
      autoCollapseOn &&
      nextW <= collapsePx &&
      !keepStandardAtSharedBoundary &&
      !state.narrowForcedStandard &&
      state.query.mode !== 'standard'
    ) {
      state.wideAutoExpandedStandard = false;
      state.autoCollapsedActive = true;
    } else if (autoExpandOn && nextW >= expandPx && state.query.mode !== 'mini' && state.query.mode !== 'rail') {
      // Widening across the expand threshold restores Standard mode locally for this window
      // (both from auto-collapsed Mini and from manually toggled Mini) without overwriting
      // the shared global viewMode for other open windows of different widths.
      if (state.autoCollapsedActive) {
        state.autoCollapsedActive = false;
      }
      const crossedUp =
        prevW > 0 &&
        (prevW < expandPx || (collapsePx === expandPx && prevW === expandPx && nextW > expandPx));
      if (
        crossedUp &&
        (state.uiState?.viewMode === 'mini' || state.uiState?.viewMode === 'rail')
      ) {
        state.wideAutoExpandedStandard = true;
      }
    }

    const nextMini = isMiniModeActive();
    const layoutNext = syncStandardLayoutState();
    state.calFitCols = layoutNext.calFitCols;

    if (state.booted && wasMini !== nextMini) {
      renderAll();
      if (nextMini && !wasMini) {
        void refreshAll(true);
      } else if (!nextMini && wasMini && !state.analytics) {
        void refreshAll(true);
      }
    } else if (state.booted && nextMini && Math.abs(nextW - prevW) >= 24) {
      renderMiniView();
    } else if (state.booted && !nextMini) {
      const calExpanded = isCardExpandedForView('calendar-trends');
      const layoutTierChanged =
        prevTwoCol !== layoutNext.twoColActive ||
        prevSingleTier !== layoutNext.singleColWidthTier ||
        prevTwoColUltra !== layoutNext.twoColUltraWide ||
        (calExpanded && !layoutNext.twoColActive && prevCalCols > 0 && prevCalCols !== layoutNext.calFitCols);
      if (layoutTierChanged || state.pendingGridRelayout) {
        state.pendingGridRelayout = true;
        flushDeferredGridRelayout();
      }
    }
  }

  function flushDeferredGridRelayout() {
    if (!state.pendingGridRelayout || !state.booted || isMiniModeActive()) return;
    if (state.gridPointerDown) return;
    const active = document.activeElement;
    if (isEditingGridFormElement(active) || (active && dom.modulesGrid?.contains?.(active))) {
      return;
    }
    state.pendingGridRelayout = false;
    renderGrid();
  }

  if (dom.modulesGrid && typeof dom.modulesGrid.addEventListener === 'function') {
    dom.modulesGrid.addEventListener('pointerdown', () => {
      state.gridPointerDown = true;
    });
    dom.modulesGrid.addEventListener('focusout', (ev) => {
      if (!state.pendingGridRelayout || !state.booted || isMiniModeActive()) return;
      if (state.gridPointerDown) return;
      if (ev?.relatedTarget && dom.modulesGrid?.contains?.(ev.relatedTarget)) return;
      setTimeout(() => {
        flushDeferredGridRelayout();
      }, 0);
    });
  }
  const releasePointerLocks = () => {
    if (state.gridPointerDown) {
      state.gridPointerDown = false;
      if (state.pendingGridRelayout) {
        setTimeout(() => {
          flushDeferredGridRelayout();
        }, 0);
      }
    }
    if (state.settingsPointerDown) {
      state.settingsPointerDown = false;
      if (state.pendingSettingsRerender && state.settingsOpen) {
        setTimeout(() => {
          if (state.pendingSettingsRerender && state.settingsOpen && !state.settingsPointerDown) {
            renderSettingsIfNotEditing();
          }
        }, 0);
      }
    }
  };
  window.addEventListener('pointerup', releasePointerLocks);
  window.addEventListener('pointercancel', releasePointerLocks);

  if (dom.settingsBody && typeof dom.settingsBody.addEventListener === 'function') {
    dom.settingsBody.addEventListener('pointerdown', () => {
      state.settingsPointerDown = true;
    });
    dom.settingsBody.addEventListener('focusout', (ev) => {
      if (!state.pendingSettingsRerender || !state.settingsOpen) return;
      if (state.settingsPointerDown) return;
      if (ev?.relatedTarget && dom.settingsBody?.contains?.(ev.relatedTarget)) return;
      setTimeout(() => {
        if (state.pendingSettingsRerender && state.settingsOpen && !state.settingsPointerDown) {
          renderSettingsIfNotEditing();
        }
      }, 0);
    });
  }

  window.addEventListener('resize', () => {
    if (state.obsPinnedCell) syncPinnedObsPopover();
    if (state.quotaPinnedPool) repositionPinnedQuotaPopover();
    if (state.update.popoverOpen) positionUpdatePopover();
    if (state.accSwitchOpen) positionAccountSwitchPopover();
    if (state.accFilterOpen) positionAccountFilterMenu();
    evaluateViewportWidth();
  });
  window.addEventListener('scroll', (e) => {
    if (state.obsPinnedCell) syncPinnedObsPopover();
    if (
      state.quotaPinnedPool &&
      e.target !== dom.quotaDetailPopover &&
      !dom.quotaDetailPopover?.contains?.(e.target)
    ) {
      repositionPinnedQuotaPopover();
    }
  }, true);

  if (typeof ResizeObserver === 'function' && dom.app) {
    const appResizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      const w = entry?.contentRect?.width || dom.app.clientWidth || window.innerWidth || 0;
      evaluateViewportWidth(w);
    });
    appResizeObserver.observe(dom.app);
  }

  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    try {
      window.sidecar.onWorkspaceChange(() => {
        if (document.visibilityState === 'visible') refreshAll(true);
      });
    } catch (_) {}
  }

  // =========================================================================
  // 21. Bootstrap
  // =========================================================================
  async function boot() {
    // Load config, server-side UI preferences, and accounts in a single parallel round-trip
    // (eliminating the 4-stage serial waterfall when switching conversations).
    let lastCfgErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const [cfgRes, uiRes, accRes] = await Promise.all([
          getJson('/api/config'),
          getJson('/api/ui-state').catch(() => null),
          getJson('/api/accounts').catch(() => null),
        ]);
        const hasUiRes = Boolean(uiRes && typeof uiRes === 'object');
        const hasAccRes = Boolean(accRes && typeof accRes === 'object');
        normalizeConfigPayload(cfgRes, {
          initUiRev: hasUiRes,
          initAccRev: hasAccRes,
          initDataRev: true,
        });
        state.configLoaded = true;
        if (!state.userChangedRange) {
          state.rangeKey = state.config.defaultRange || '7d';
        }
        if (hasUiRes) {
          applyRestoredUiState(uiRes);
        } else {
          updateThemeToggleBtn();
        }
        if (hasAccRes) {
          state.accountsState = accRes;
          reconcileSelectedAccount();
        }
        lastCfgErr = null;
        break;
      } catch (err) {
        lastCfgErr = err;
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
        }
      }
    }
    if (lastCfgErr) {
      state.globalError = t('header.configLoadErr', { msg: lastCfgErr.message });
    }

    state.viewportWidth = measureEffectiveViewportWidth() || state.viewportWidth || 0;
    syncViewModeLayout();

    // Load core session/analytics/quota in parallel while non-blocking metadata loads in background.
    await refreshAll(true, { isBoot: true });
    if ((!state.configLoaded || state.analyticsError || state.sessionError) && !state.refreshing) {
      await new Promise((r) => setTimeout(r, 400));
      await refreshAll(true, { isBoot: true });
    }

    dom.loadingShell.classList.add('hidden');
    dom.app.classList.remove('hidden');
    state.booted = true;
    state.viewportWidth = measureEffectiveViewportWidth() || state.viewportWidth || 0;
    if (syncUiRef) {
      void syncUiRef.fetchSyncStatus({ silent: true }).then(() => {
        state.onboarding.syncStatusReady = true;
        renderOnboardingBanner();
      });
    } else {
      state.onboarding.syncStatusReady = true;
    }
    void fetchAutoQuotaStatus().then(() => {
      renderOnboardingBanner();
    });
    void fetchAccountSwitcherStatus();
    renderAll();
    renderOnboardingBanner();
    if (state.query.openSettings) openSettings();
    resetRefreshTimer();
  }

  boot();
})();
