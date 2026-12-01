(() => {
  'use strict';

  // =========================================================================
  // 1. Theme Sync (mirrors swarm_board preload.js luminance probing)
  // =========================================================================
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncTheme();
  new MutationObserver(() => syncTheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style']
  });

  // =========================================================================
  // 2. Host Sidecar & REST Helpers
  // =========================================================================
  function apiFetch(path, options) {
    if (window.sidecar && typeof window.sidecar.fetch === 'function') {
      return window.sidecar.fetch(path, options);
    }
    const rel = typeof path === 'string' && path.startsWith('/') ? '.' + path : path;
    return fetch(rel, options);
  }

  async function getJson(path) {
    const res = await apiFetch(path, { method: 'GET' });
    if (!res.ok) {
      let msg = `${res.status}`;
      try {
        const errBody = await res.json();
        if (errBody && errBody.error) msg = errBody.error;
      } catch (_) {}
      throw new Error(`${path}: ${msg}`);
    }
    return res.json();
  }

  async function postJson(path, body) {
    const res = await apiFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {})
    });
    if (!res.ok) {
      let msg = `${res.status}`;
      try {
        const errBody = await res.json();
        if (errBody && errBody.error) msg = errBody.error;
      } catch (_) {}
      throw new Error(`${path}: ${msg}`);
    }
    return res.json();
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
      hideHeader: false
    };
    try {
      const sp = new URLSearchParams(window.location.search);
      const qLang = normalizeLang(sp.get('lang'));
      if (qLang) out.lang = qLang;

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
    } catch (_) {}
    return out;
  }

  // =========================================================================
  // 4. Bilingual I18N Dictionary (zh-CN / en)
  // =========================================================================
  const I18N = {
    'zh-CN': {
      common: {
        help: '帮助说明',
        readFailed: '读取失败',
        unknownModel: '未知模型',
        unknownWorkspace: '未知工作区',
        unknownPool: '未知池',
        unknown: '未知',
        turns: '轮',
        justNow: '刚刚',
        secAgo: '{n}s 前',
        minAgo: '{n}m 前',
        hrAgo: '{n}h 前',
        dayAgo: '{n}d 前',
        all: '全部',
        cancel: '取消',
        edit: '编辑',
        delete: '删除',
        close: '收起',
        copied: '已复制！',
        copyFailed: '复制失败'
      },
      header: {
        freshnessTitle: '数据更新状态',
        preparing: '准备中',
        refreshing: '刷新中',
        error: '异常',
        paused: '已暂停',
        manual: '手动',
        pending: '待同步',
        refreshIntervalTitle: '自动刷新间隔（面板不可见时自动暂停）',
        refreshIntervalAria: '自动刷新间隔',
        off: '关',
        refreshNow: '立即刷新',
        settingsTitle: '面板设置',
        themeToggleTitle: '切换浅色 / 深色主题',
        readonlyTitle: '只读模式：写操作与后台同步已禁用',
        readonlyBadge: '只读',
        switchSessionAria: '切换对话会话',
        matrixPopoverAria: '矩阵单元格详情',
        updatePopoverAria: '更新详情',
        rangeGroupAria: '全局时间范围',
        rangeToday: '今日',
        rangeAll: '全部',
        rangeCustom: '自定义',
        fromDateAria: '开始时间',
        toDateAria: '结束时间',
        apply: '应用',
        sourcesBadgeTitle: '点击配置数据源',
        sourcesBoth: '桌面端 + CLI',
        sourcesDesktop: '仅桌面端',
        sourcesCli: '仅 CLI',
        sourcesNone: '未选数据源',
        emptyTitle: '所有模块已关闭',
        emptyDesc: '可在设置中开启实时上下文、缓存诊断、Token 流向、成本分析、热力图、缓存观测台或额度对齐模块。',
        openSettings: '打开设置',
        configLoadErr: '配置加载失败，已使用默认布局: {msg}',
        configSaveErr: '保存设置失败: {msg}',
        refreshFailed: '刷新失败'
      },
      source: {
        desktop: '桌面端',
        cli: 'CLI'
      },
      pricingSrc: {
        default: '默认',
        remote: '远程',
        override: '覆写',
        unpriced: '未定价'
      },
      modules: {
        'live-context': {
          title: '实时上下文',
          desc: '当前会话模型、压缩阈值进度条与上下文构成拆解',
          setHelp: '展示内容：当前活跃会话的模型上下文占用、Auto-Compact 压缩上限及各部分构成。\n何时开启：需要实时盯盘长对话何时接近自动压缩时开启。\n扫描范围：仅读取当前活跃对话的单个 SQLite 库（极低开销）。',
          headHelp: '进度条上限为模型 Auto-Compact 自动压缩阈值（而非原始理论窗口）。\n55% 为中位警戒线，80% 为高压临界线；接近上限时系统将触发自动摘要并重置部分缓存前缀。'
        },
        'cache-diagnostics': {
          title: 'Prompt Cache 诊断',
          desc: '最近轮次缓存命中率、冷启动检测与逐轮走势',
          setHelp: '展示内容：当前会话最近一轮与累计 Prompt Cache 命中率、冷启动/骤降标记与缓存节省。\n何时开启：排查单次对话缓存是否频繁失效时开启。\n扫描范围：仅读取当前活跃对话的单个 SQLite 库。',
          headHelp: '缓存命中率 = cacheRead / (cacheRead + uncachedIn)。\n缓存节省美元 = 命中的 cacheRead tokens × (普通输入单价 - 缓存读取单价)，反映相对全额未缓存输入的节省基线。'
        },
        'io-flow': {
          title: '输入输出与 Token 流向',
          desc: '未缓存输入 / 缓存读 / 思考 / 可见输出占比与 TTFT',
          setHelp: '展示内容：未缓存输入、缓存读、思考过程与可见输出的 Token 比例及 TTFT / 生成耗时。\n何时开启：需要对比推理思考占比或响应延迟时开启。\n扫描范围：「本会话」仅扫单库；「全局」会按时间范围查询本地历史索引。',
          headHelp: '按 4 类 Token 桶拆分：Uncached In（新输入）、Cache Read（前缀命中）、Thinking Out（推理思考）、Visible Out（最终回复）。\nTTFT 为首 Token 延迟，生成耗时为完整流式输出持续时间。'
        },
        'model-cost': {
          title: '模型分布与 API 等价成本',
          desc: '按模型与工作区汇总用量、长上下文计费与缓存节省',
          setHelp: '展示内容：各模型与工作区的用量排名、缓存节省及 >200k 长上下文阶梯计费明细。\n何时开启：需要盘点周期消耗分布或对比不同模型成本时开启。\n扫描范围：查询所选时间范围内本地历史索引（桌面端 / CLI）。',
          headHelp: '「API 等价」按公开 API 标准单价估算算力价值，不代表订阅制实际扣费。\n部分模型在单轮总输入 >200k tokens 时触发长上下文阶梯溢价，面板会自动分段计价并标注轮次。'
        },
        'calendar-trends': {
          title: '使用日历热力图与趋势',
          desc: '活跃连续天数、14 日走势及交互式日历下钻',
          setHelp: '展示内容：连续活跃天数、今日 vs 7 日均值、14 天柱状趋势及交互式日历热力图。\n何时开启：想复盘长期使用节奏或按日期回溯特定对话开销时开启。\n扫描范围：查询本地历史索引中的所有已索引日期。',
          headHelp: '热力图颜色按有记录活跃日（非零天数）的四分位数 Q1 / Q2 / Q3 划分为 4 档强度。\n点击任意日期方块可下钻加载当日全部会话与费用明细。'
        },
        'cache-observatory': {
          title: '全局缓存观测台',
          desc: '跨对话追踪模型 × 空闲间隔命中率衰减、0% 意外断崖与边界截断',
          setHelp: '展示内容：跨会话「模型 × 空闲间隔」命中率矩阵、对数散点图、意外 0% 断崖 / 边界截断异常及一键脱敏 Issue 报告。\n何时开启：排查特定模型随请求间隔衰减、疑似 TTL 失效或上下文边界截断问题时开启（默认关闭）。\n扫描范围：按所选时间范围扫描历史索引中的全部连续轮次对。',
          headHelp: '空闲间隔 = 本轮发起时间 - 上轮完成时间；发起间隔 = 本轮发起时间 - 上轮发起时间。\n意外 0% 断崖：上轮命中 ≥70% 且未换模/未压缩，本轮却突然 0 命中。\n边界截断：上轮命中 ≥70%，本轮骤降至 <40% 且缓存读落在 5k~28k。\n回弹恢复：异常断崖后的下一轮立刻恢复 ≥70% 命中，指向瞬态路由/缓存抖动而非前缀变化。'
        },
        'request-speed': {
          title: '请求日志与速度',
          desc: '分页请求流水、TTFT / 纯生成与端到端 TPS、时段均值与总值统计',
          setHelp: '展示内容：按需分页的逐条请求明细（输入/缓存命中/输出/首字/TPS/API 等价费用）以及按模型、按时段的平均值与总值速度统计。\n何时开启：需要排查单次请求耗费、对比模型吐字速率或按时段追踪速度波动时开启。\n扫描范围：统计汇总复用当前范围索引，请求明细仅在展开后按页查询。',
          headHelp: '所有费用均按纯 API 标价（三层定价引擎）计算，不乘任何额度校准倍率。\n同时展示纯生成 TPS（输出 ÷ 生成耗时）与端到端 TPS（输出 ÷ 总耗时）；聚合口径支持在「Token 加权」与「逐条中位 P50」之间正交切换。'
        },
        'quota-budget': {
          title: '订阅额度与总额反推',
          desc: '手动记录剩余 % 对齐点，推算周期隐含总额度与置信区间',
          setHelp: '展示内容：基于手动记录的剩余百分比（支持 2 位小数）与区间花费，反推订阅周期隐含总额度及消耗节奏。\n何时开启：想估算 5h/7d 订阅池的隐含美元总额度与剩余可用量时开启（默认关闭）。\n扫描范围：读取对齐锚点表及锚点时间段内的本地索引花费。',
          headHelp: '输入精度步长（如 94.25% 对应 0.01% 步长，误差半径 ±0.005%）决定每次 Δu 的区间不确定性。\n面板基于多段有效 Δu 消耗加权反推隐含总额度，并给出 95% 置信区间（CI）。'
        }
      },
      ctx: {
        noActive: '无活跃会话',
        noData: '当前会话暂无上下文遥测数据（发送首轮对话后自动出现）。',
        warn55: '55% 警戒线',
        warn80: '80% 高压线',
        turnsDur: '轮次: {turns} · 时长: {dur}',
        nearCompact: '接近压缩阈值',
        markers: '55% / 80% 标线',
        nearWarnBanner: '⚠ 上下文已达压缩阈值附近（≥75%），即将触发自动摘要或前缀重算。',
        uncategorized: '未分类',
        chartAria: '上下文构成堆叠图',
        noBreakdown: '暂无上下文构成明细（仅最新轮次保留构成快照）。',
        lastReply: '上次回复 {time} · 已过 {age}',
        freshHot: '缓存可能仍热',
        freshWarn: '临界可能衰减',
        freshCold: '大概率已失效',
        freshPrevCold: '上轮冷启动',
        freshTipEmpirical: '基于近 {hours}h 内 {scope} 的 {total} 轮实测（当前 {bucket} 区间 {n} 轮：保活率 {keep}%，Token 命中 {hit}%）。',
        freshTipNeighbor: '基于近 {hours}h 内 {scope} 的 {total} 轮实测（当前 {bucket} 区间样本不足，参考相邻 {refBucket} 区间保活率 {keep}%）。',
        freshTipPrior: '近 {hours}h 实测样本不足，当前按经验阈值参考（<5m 热 / 5–15m 临界 / >15m 大概率失效）。',
        freshTipPrevCold: '上一轮缓存命中为 0%（冷启动），下一轮需视本次写入是否已建立前缀而定。',
        freshScopeAll: '全模型'
      },
      reqSpeed: {
        tabRequests: '请求明细',
        tabSpeed: '速度与时段',
        aggWeighted: 'Token 加权',
        aggWeightedShort: '加权',
        aggP50: '逐条 P50',
        aggSettingName: 'TPS 汇总聚合方式',
        aggSettingDesc: '正交作用于纯生成 TPS 与端到端 TPS 的统计汇总',
        aggSettingHelp: 'Token 加权（∑输出 ÷ ∑耗时）：免疫极短响应畸高，反映真实吞吐。\n逐条 P50：对每条请求独立算 TPS 后取中位数，反映典型单次请求的体感速度。',
        kpiRequests: '总请求数',
        kpiTtft: '首字 TTFT',
        kpiTps: 'TPS 生成/E2E',
        kpiOutCost: '输出 / 等价 $',
        kpiTtftSub: 'P50 {p50} · 均 {avg}',
        kpiOutSub: '总输出 {out} · 均 {avgCost}',
        latestPrefix: '最近',
        emptyRange: '所选时间范围与账号下暂无请求记录。',
        filterAllModels: '全部模型',
        filterAllSources: '全部来源',
        flagCold: '仅 0% 未命中',
        flagSlow: '慢请求 ≥15s',
        sortTime: '按时间',
        sortCost: '按费用',
        sortTtft: '按首字',
        sortTps: '按生成 TPS',
        sortE2eTps: '按端到端 TPS',
        sortTokens: '按 Token',
        colTime: '时间 / 模型',
        colTokens: '输入 / 缓存 / 输出',
        colSpeed: '首字 / TPS',
        colCost: 'API 等价',
        hitShort: '命中',
        inShort: '入',
        outShort: '出',
        ttftShort: '首字',
        genShort: '生成',
        e2eShort: 'E2E',
        lowConfTip: '生成耗时 <50ms（极短响应），单条生成 TPS 不计入高置信值',
        detailSession: '会话',
        detailWorkspace: '工作区',
        detailReqId: '请求 ID',
        detailInSplit: '输入拆解：未缓存 {uncached} · 缓存读 {cache} ({hit}%) · 总输入 {tot}',
        detailOutSplit: '输出拆解：思考 {think} · 可见 {vis}',
        tokensTripleTip: '未缓存输入 / 缓存读取 / 总输出',
        detailTiming: '耗时：首字 {ttft} · 生成 {gen} · 总计 {tot}',
        detailSaved: '缓存节省 {saved}',
        pageSummary: '共 {total} 条 · 第 {page}/{pages} 页',
        prevPage: '上一页',
        nextPage: '下一页',
        perPage: '{n} 条/页',
        loadingPage: '加载请求明细…',
        noMatchingReqs: '当前筛选条件下没有匹配的请求记录。',
        summaryTotals: '区间总值',
        summaryAverages: '均值与分位',
        statTotalReq: '请求总数',
        statTotalTokens: '总 Token',
        statTotalOut: '总输出（含思考）',
        statTotalCost: 'API 等价总费',
        statCacheSaved: '缓存总节省',
        statAvgCost: '单请求均价',
        statAvgOut: '均输出 Token',
        statTtftDist: '首字 P50 / 均 / P95',
        statDecodeTps: '纯生成 TPS',
        statE2eTps: '端到端 TPS',
        byModelTitle: '按模型速度与费用对比',
        modelColReq: '请求',
        modelColTtft: '首字 (P50/均)',
        modelColTps: '生成 / E2E TPS',
        modelColCost: '总价 / 均价',
        periodTitle: '按时段统计（均值 & 总值）',
        periodColTime: '时段',
        periodColVol: '请求 / 总 Token',
        periodColSpeed: '首字 / 生成·E2E TPS',
        periodColCost: '总价 / 均价',
        periodNoData: '暂无时段聚合数据。'
      },
      cache: {
        noDataBadge: '无会话数据',
        noDataBody: '当前会话暂无 Prompt Cache 统计。',
        coldBadge: 'Cold 启动',
        hitBadge: '命中 {pct}',
        lastTurn: '最近一轮',
        hitSub: '{n} 命中',
        sessionTotal: '会话累计',
        cacheSaved: '缓存节省',
        vsUncached: '相对未缓存',
        noTrajectory: '暂无逐轮缓存轨迹。',
        recentTitle: '近 {n} 轮输入命中构成',
        legendCacheRead: 'Cache Read',
        legendUncached: 'Uncached',
        legendCold: 'Cold',
        legendDrop: '骤降',
        chartAria: '逐轮缓存命中柱状图',
        tipHit: '命中率',
        tipCold: ' [Cold 启动]',
        tipDrop: ' [缓存骤降]'
      },
      io: {
        scopeSession: '本会话',
        scopeGlobal: '全局',
        noSession: '当前会话暂无 Token 流向记录。',
        noGlobal: '所选时间范围内暂无 Token 流向记录。',
        barAria: 'Token 流向比例条',
        uncachedShort: '未缓存',
        cacheReadShort: '缓存读',
        thinkingShort: '思考',
        visibleShort: '输出',
        uncachedFull: '未缓存输入 (Uncached In)',
        cacheReadFull: '缓存读取 (Cache Read)',
        cacheWriteNote: '(写 {n})',
        thinkingFull: '思考输出 (Thinking Out)',
        visibleFull: '可见输出 / 总输出',
        latencyRow: '平均响应延迟 (TTFT / 生成)',
        longCtxPill: '>200k 长上下文 {n} 轮',
        unpricedPill: '未定价模型 {n} 轮'
      },
      cost: {
        badge: 'API 等价估算',
        noData: '正在加载或暂无用量统计。',
        savedPill: '缓存已省 {usd}',
        longCtxPill: '>200k {n}轮',
        unpricedPill: '未定价 {n}轮',
        emptyRange: '所选时间范围内无模型消费记录。',
        byModel: '按模型 ({n})',
        bySession: '按会话 ({n})',
        byWorkspace: '按工作区 ({n})',
        sortCost: '成本',
        sortTokens: 'Tokens',
        sortTurns: '轮次',
        sortCache: 'Cache%',
        modelSub: '{turns} 轮 · {tok} tok · 缓存 {cache}',
        sessionSub: '{turns} 轮 · 峰值 {peak} · 缓存 {cache}',
        inspectSession: '定位分析 →',
        pinnedSessionNote: '当前定位查看历史会话',
        backToLiveSession: '回到当前会话',
        wsSub: '{turns} 轮 · {tok} tok'
      },
      cal: {
        badge: '趋势',
        noData: '暂无日历趋势数据。',
        streak: '连续 {n} 天',
        no7dBase: '无 7 日基准',
        vs7d: '{delta} vs 7d 均值',
        todayPrefix: '今日',
        avg7dPrefix: '/ 7d均',
        sparkAria: '近 14 天消费迷你柱状图',
        metricCost: '等价 $',
        metricTokens: 'Tokens',
        metricTurns: '轮次',
        less: '少',
        more: '多',
        heatmapAria: '每日使用日历热力图',
        drillHint: '点击任意日期方块可下钻查看当日会话与费用明细。',
        loadingDay: '正在加载 {date} 明细…',
        unnamedSession: '未命名会话',
        noConvsDay: '当日无对话记录。',
        dayLabels: { mon: '一', wed: '三', fri: '五' },
        monthLabel: (m) => `${m + 1}月`,
        tipCost: '成本',
        tipTurns: '轮次'
      },
      obs: {
        badgeOk: '跟随命中 {pct}',
        badgeMiss: '{n} 次 0% 断崖',
        noDataBadge: '等待数据',
        noDataBody: '所选时间范围内暂无多轮对话缓存观测数据。',
        kpiFollowHit: '跟随轮命中率',
        kpiFollowSub: '{n} 个跟随轮次',
        kpiFullMiss: '意外 0% 断崖',
        kpiBounceSub: '{n} 次瞬态回弹',
        kpiBoundaryCut: '边界截断',
        kpiBoundarySub: '换模 {sw} · 压缩 {cmp}',
        kpiPenalty: 'Miss 额外代价',
        kpiWastedSub: '{tok} 浪费',
        matrixTitle: '模型 × 空闲间隔 矩阵',
        matrixSub: '不含 Turn-0 冷启动 · 格内为命中率',
        matrixLegend: '主：{primary}{sub} · 悬停预览 / 点击固定全量',
        matrixLegendSub: ' · 副：{subs}',
        matrixCfgTitle: '矩阵指标设置',
        matrixReset: '恢复默认',
        matrixColMetric: '指标',
        matrixColPrimary: '主(色阶)',
        matrixColSub: '格内小字',
        matrixPrimaryTag: '主',
        matrixSubTag: '副',
        matrixCfgNote: '可自由勾选任意项作为格内小字（每项一行）；切换主指标时原主指标会自动保留为小字；全部指标均在悬浮/点击弹窗中完整展示。',
        gapBtnLabel: '区间 · ≤{max}',
        gapCfgTitle: '时间区间断点',
        gapPresetsLabel: '常用断点（勾选即生效）',
        gapCustomLabel: '自定义断点（支持 s / m / h）',
        gapCustomPlaceholder: '如 45s、3m、45m、4h',
        gapAddBtn: '添加',
        gapCustomTags: '自定义：',
        gapPreviewLabel: '当前区间（{n} 档）：',
        gapCfgNote: '最小点左侧为 <=min，最大点右侧为 >max，相邻两点自动组成中间区间（1~12 个断点）。',
        gapErrInvalid: '无法解析时长，请输入如 45s、3m、45m、2h（范围 1s~24h）',
        gapErrMinOne: '至少需要保留 1 个时间断点',
        gapErrMax: '最多支持 12 个时间断点，请先取消部分再添加',
        metricFull: {
          keepRate: '缓存保活率',
          weightedHit: 'Token 实际命中率',
          avgCost: '轮均花费',
          totalCost: '区间总花费',
          missPenalty: 'Miss 额外罚金',
          turns: '样本轮次数'
        },
        metricShort: {
          keepRate: '保活率',
          weightedHit: '命中率',
          avgCost: '轮均价',
          totalCost: '总花费',
          missPenalty: 'Miss罚金',
          turns: '轮次'
        },
        popTurns: '{n} 轮',
        popKeepRate: '缓存保活率',
        popWeightedHit: 'Token 实际命中率',
        popTurnAvgSub: '轮均 {pct}',
        popAnomalies: '异常事件',
        popAnomNone: '无异常',
        popAnomFullMiss: '{n} 断崖',
        popAnomBoundary: '{n} 截断',
        popAnomBounce: '{n} 回弹',
        popAvgCost: '轮均 API 花费',
        popTotalCost: '区间总花费',
        popMissPenalty: 'Miss 额外罚金',
        popPerTurn: '{usd}/轮',
        popCacheSaved: '缓存已省费用',
        popAvgCtx: '平均输入上下文',
        popCacheVsIn: '缓存读 / 总输入',
        popWastedTok: '浪费 Token',
        popUnbucketed: '注：含 {n} 轮因缺少时间戳未归入空闲区间桶',
        popPinHint: '点击单元格可固定详情卡',
        popClose: '关闭',
        colModel: '模型',
        colTotal: '总计',
        scatterTitle: '空闲间隔 vs 命中率（对数散点图）',
        filterAll: '全部',
        legendHit: '正常命中',
        legendFullMiss: '0% 断崖',
        legendBoundary: '边界截断',
        legendLowHit: '低命中',
        kindHit: '正常命中',
        kindFullMiss: '意外 0% 断崖',
        kindBoundary: '边界截断',
        kindLowHit: '低命中',
        bounceYes: '是（下轮恢复）',
        bounceNo: '否',
        bounceBadge: '回弹恢复',
        showAnomalies: '展开 Top 异常 ({n})',
        hideAnomalies: '收起 Top 异常 ({n})',
        showWastedSessions: '浪费会话榜 ({n})',
        hideWastedSessions: '收起浪费会话 ({n})',
        wastedSessionSub: '{turns} 跟随 · 0%断崖 {misses} · 截断 {cuts} · 命中 {hit}',
        noWastedSessions: '当前时间范围内无明显缓存失效浪费的会话。',
        inspectSession: '定位会话 →',
        copyIssue: '复制脱敏 Issue 报告',
        noAnomalies: '当前时间范围内未检测到 0% 断崖或边界截断异常。',
        noScatterPoints: '当前筛选条件下暂无散点数据。',
        tipHitsTotal: '命中/总轮: {hits}/{total} (Miss {misses})',
        tipAvgHit: '平均命中率: {pct}',
        tipWeighted: '加权命中率: {pct}',
        tipIdleGap: '空闲间隔',
        tipStartGap: '发起间隔',
        tipSeq: '前→本→后',
        tipBounce: '瞬态回弹',
        tipPenalty: '浪费 / 代价',
        scatterAria: '空闲间隔与命中率对数散点图',
        scatterSliceLbl: '区段',
        scatterGranAll: '全部',
        scatterPrevBtn: '上一个区段',
        scatterNextBtn: '下一个区段',
        scatterComparePrev: '对比上一段',
        scatterCurTag: '当前段',
        scatterPrevTag: '上一段',
        scatterFewSlices: '当前范围内该粒度仅有 {n} 个非空区段，可切更大时间范围查看历史对比。',
        viewMatrix: '矩阵',
        viewTimeline: '时段趋势',
        viewCompare: '区间对比',
        gran1h: '1h',
        gran5h: '5h',
        gran1d: '1d',
        gran7d: '7d',
        zoneActive: '≤5m 活跃',
        zoneAll: '全部间隔',
        timeModeChart: '趋势图',
        timeModeHeatmap: '热力表',
        timelineLegend: '绿线：加权命中率（空心/虚线为 n<10 低样本）· 底柱：样本量 · 下条：意外 0% 断崖率',
        timelineHitBand: '命中率 & 样本量',
        timelineMissBand: '意外 0% 断崖率',
        timelineFewSlices: '当前粒度仅有 {n} 个非空时段，可切换更细粒度或扩大全局时间范围。',
        jumpRange7d: '临时切到 7d 看历史',
        jumpRange30d: '切到 30d',
        sliceDetailTitle: '时段明细',
        sliceModelsLabel: '模型构成',
        colPeriod: '时段',
        colTurns: '轮次',
        colActiveHit: '≤5m 命中',
        colActiveMiss: '≤5m 0%断崖',
        colOverallHit: '总命中',
        colPenalty: 'Miss罚金',
        comparePresetLatest: '近 {g} vs 上一档',
        comparePresetPrior3: '近 {g} vs 前 3 档汇总',
        comparePresetRecent3: '最近 3 档',
        comparePresetCustom: '自选 (2–4)',
        compareMetricKeep: '保活率 %',
        compareMetricHit: 'Token 命中 %',
        comparePickHint: '点击下方时段标签挑选 2–4 个区间叠加对比（已选 {n}/4）：',
        compareActiveZone: '活跃区 ≤5m',
        compareDeltaTitle: '最新 vs 基准变化',
        compareCopyMd: '复制对比 Markdown',
        compareNeedTwo: '至少需要 2 个非空时段才能进行区间对比。',
        compareLatestSlice: '最新 {g}',
        comparePriorSlices: '前 {n} 档',
        ctrlSliceLen: '区段长度',
        ctrlGapScope: '空闲范围',
        ctrlMetric: '对比指标',
        ctrlModel: '模型',
        ctrlDisplay: '展示',
        ctrlCurves: '对比曲线',
        allModelsOption: '全部模型 ({n})',
        timelineAria: '分时段缓存命中率与断崖趋势图',
        compareAria: '多时段空闲间隔缓存保留率对比曲线',
        lowSampleTag: '低样本',
        noTimelineData: '当前筛选条件下暂无分时段缓存数据。'
      },
      quota: {
        remaining: '剩余',
        used: '已用',
        paceFastBad: '超速',
        paceFastWarn: '偏快',
        paceOk: '充裕',
        paceLabel: '节奏 {ratio}x · {lbl}',
        cycleWindow: '周期 {start} → {end}',
        cycleWindowInferred: '推断新周期 {start} → {end}',
        cycleExpired: '已过重置点 · 待录新快照',
        cycleExpiredNew: '新周期已开启 · 已耗 {usd} · 待录新快照',
        cycleAwaiting: '新周期未开始 · 待录新快照',
        prevCycleRef: '上周期参考 ~{usd}',
        cycleTotalSpend: '本周期已耗 {usd}',
        originBootBadge: '周期起点推算',
        originBootHint: '当前从周期起点 100% 起算（不含跨设备消耗），再录一次快照后自动切回差分校准。',
        cycleOriginRef: '全周期口径对照 ~{usd}',
        resetConflictBadge: '重置时间冲突',
        resetConflictHint: '同周期内存在不兼容的重置时间读数，已优先采用最新显式录入。',
        projectedNow: '推算 {pct}',
        spentSince: '锚点后已耗 {usd}',
        sinceAnchorShort: '锚点后 +{usd}',
        spendBreakdownTip: '本周期累计 {cycle} · 上次对齐后新增 {since}',
        emptyDesc: '尚未记录订阅额度对齐点。展开卡片后可记录当前的精确剩余百分比（如 94.25%），自动反推周期隐含总额度。',
        formTitle: '快速记录对齐点',
        poolLabel: '额度池',
        pool3p: '第三方',
        windowLabel: '统计窗口',
        win5h: '5h 窗口',
        win7d: '7d 周期',
        pctLabel: '当前剩余百分比 (%)',
        pctPlaceholder: '例如 94.25',
        pctHint: '支持最多 2 位小数（如 94.25）；系统会自动识别小数精度以计算置信区间误差。',
        resetLabel: '重置倒计时 / 时间（可选）',
        resetPlaceholder: '如 6d 23h、3h20m、11-28 10:30',
        resetHint: '支持 6d 23h / 5天3小时 / 3h20m / 11-28 10:30 / HH:MM',
        resetInheritHint: '留空自动沿用本周期重置 ({time})，新周期请重填',
        resetPreview: '预计重置: {time}',
        resetPreviewCycle: '预计重置 {time}{prec} · 本周期 {start} → {end}（早于 {start} 自动折叠）',
        resetPrecHour: ' (±1h)',
        resetOutOfWindow: '重置时间超出 {wt} 窗口范围，请检查是否选错 7d / 5h',
        resetBad: '无法解析时间格式（支持 6d 23h、5天3小时、3h20m、11-28 10:30 或 HH:MM）',
        captureTimeLabel: '记录时刻',
        now: '此刻',
        custom: '自定义',
        noteLabel: '备注（可选）',
        notePlaceholder: '例如：IDE 设置面板截图校准',
        submitting: '记录中…',
        submitBtn: '记录时间点',
        impliedTitle: '{pool} · {wt} 隐含总额度',
        statusOk: '高置信',
        statusLow: '低置信',
        statusCal: '校准中',
        statusNewCycle: '新周期',
        calObservedDelta: '观测变化 {du}%',
        calSegCount: '有效段 {seg}',
        calNextHint: '额度百分比尚未出现足够变化，继续使用后再对齐一次即可推算总额度。',
        effDelta: '观测消耗 {du}% · {seg} 段 · 校准花费 {usd}',
        impliedRem: '推算剩余 {usd}',
        ciOpenHigh: '[{low}, ∞)',
        mixedWarn: '⚠ 检测到同池内多模型混用方差较大，反推总额仅供参考。',
        historyTitle: '历史对齐记录 ({n})',
        currentHistoryTitle: '当前 7d 周期记录 ({n})',
        noCurrentAnchors: '当前 7d 周期尚无对齐记录。',
        poolCycleNoReset: '未设重置时间（填入后可自动划界）',
        poolCycleEmptyNew: '新周期尚无快照（本周期已耗 {usd}）',
        poolCycleEmptyIdle: '新周期尚未开始，待录首个快照',
        showOlderCycles: '展开历史周期及其他记录 ({m})',
        hideOlderCycles: '收起历史周期及其他记录 ({m})',
        olderGroup7d: '历史 7d 周期',
        olderGroup5h: '5h 窗口记录',
        cycleGroupMeta: '花费 {usd}',
        cycleGroupEst: '估值 ~{usd}',
        precision: '精度 {step}%',
        resetAt: '重置 {time}',
        resetInheritedTag: '继承',
        editResetBtn: '改重置',
        editResetSave: '保存',
        editResetClear: '清空',
        editResetCancel: '取消',
        editResetPlaceholder: '如 6d 23h 或 11-28 10:30',
        invalidPct: '请输入 0 到 100 之间的有效剩余百分比（支持最多 2 位小数，如 94.25）',
        recordFailed: '记录失败: {msg}',
        updateFailed: '更新失败: {msg}',
        deleteFailed: '删除失败: {msg}',
        subsetBase: '基准',
        subsetM: '模型 (M)',
        subsetC: '缓存 (C)',
        subsetO: '输出 (O)',
        subsetMC: '模型+缓存',
        subsetMO: '模型+输出',
        subsetCO: '缓存+输出',
        subsetMCO: '全因子 (M+C+O)',
        factorM: '模型倍率 (M)',
        factorC: '缓存倍率 (C)',
        factorO: '输出倍率 (O)',
        factorShortM: 'M 模型',
        factorShortC: 'C 缓存',
        factorShortO: 'O 输出',
        tagReady: '就绪',
        tagExplore: '可试用',
        tagLocked: '未解锁',
        tagAllReady: 'M / C / O 全部就绪',
        tagSingleModel: '仅 1 个',
        tagLowShare: '占比 <{minPct}%',
        tagLowVar: '波动不足',
        tagNeedSegs: '{cur}/{req} 段',
        tagNeedAnchors: '需 2+ 锚点',
        calibBadgeHelp: '分别估算三项因素对实际扣额的影响：\n• 模型 (M)：不同模型的耗额倍率差异\n• 缓存 (C)：缓存读取是否按更低倍率扣额\n• 输出 (O)：长输出/思考是否更费额度\n数据不足时自动回退基准 API 价格，避免过拟合。',
        mixEqHint: '当前配比等效',
        clamped: '受限',
        exploratoryBadge: '试用中',
        exploratoryTip: '当前组合处于手动试用阶段（未达自动采纳门槛：{reason}），波动会略大，仅供参考。',
        stripBase: '基准',
        stripCache: '缓存',
        stripOutput: '输出',
        maeStrip: '误差 ±{mae}pp',
        labTitle: '权重校准实验室',
        labSummary: '推荐 {rec} · {n} 段',
        modeAuto: '自动择优',
        modeAutoHelp: '在数据达标的组合中自动挑选预测误差最低的方案。',
        modeManual: '手动 {mode}',
        allFactorsUnlocked: '模型、缓存、输出三项因子数据都已充足，可自由组合或保持自动择优。',
        exploreOnlyHint: '当前已可手动试用，但样本暂未达自动采纳标准：{reason}',
        manualFallbackHint: '组合 {subset} 暂不可用（{reason}），已回退至 {fallback}。',
        subsetIneligible: '有效段数或区分度不足',
        reasonNeedAnchors: '至少需要 2 条额度有明显下降的记录，才能形成校准段。',
        reasonMSingleModel: '本周期只用到了 1 个模型，暂时无法对比不同模型的耗额倍率；混用 2 个以上模型后自动解锁。',
        reasonMLowShare: '副模型花费占比不足 {minPct}%，样本太少，暂无法区分模型倍率。',
        reasonMLowStd: '各段里的模型搭配比例几乎相同，暂时拆不开各自的耗额权重。',
        reasonMNeedSegs: '还需要 {need} 段模型搭配不同的消耗记录（当前 {cur}/{req} 段），凑齐后即可拟合模型倍率。',
        reasonMAutoShareOrSegs: '副模型占比 {sharePct}% 偏低（自动采纳需 ≥10% 或 ≥6 段）',
        reasonCLowStd: '各段的缓存命中率几乎一致，暂时分不清缓存读取的独立扣额比例。',
        reasonCNeedSegs: '还需要 {need} 段缓存命中率有波动的消耗记录（当前 {cur}/{req} 段），用于判断缓存读取的折扣倍率。',
        reasonOLowStd: '各段的输出占比几乎一致，暂时分不清长输出/思考的独立扣额比例。',
        reasonONeedSegs: '还需要 {need} 段输出占比有波动的消耗记录（当前 {cur}/{req} 段），用于判断输出 Token 是否更费额度。',
        reasonSubsetNeedSegs: '同时拟合 {subset} 还需要 {need} 段记录（当前 {cur}/{req} 段）',
        reasonSubsetCollinear: '{subset} 几项变化高度同步，暂时无法分开估算',
        reasonSubsetLowEffDf: '{subset} 现有样本区分度偏低，暂不建议开启',
        promoIntro: '首销 {pct}% 优惠，截至 {date}',
        smoothSegSummary: '{anchors} 锚点 → {segs} 段 (合并 {merged} 处抖动)',
        smoothHuberTag: '降权 {n} 处异常',
        smoothTipInfo: '自动合并额度结算延迟造成的微小抖动，并降低偶发跳变的权重，让估算更稳定。',
        baseAnchorLabel: '基准标尺模型',
        anchorSrcDefault: '默认',
        anchorSrcUser: '自定义',
        anchorSrcFallback: '自动回退',
        anchorPoolQ: '基准口径 Q: ~{usd}',
        anchorPoolQHelp: '「基准口径 Q」指全部使用 1.00× 基准模型时的周期总额度。\n卡片顶部大字按你当前混用配比折算，方便切换选项时平滑对比。',
        paramBase: '基准 1.00×',
        paramFitted: '已拟合',
        paramDefault: '默认 1.00×',
        paramCacheName: '缓存读取倍率',
        paramOutName: '输出 / 思考倍率',
        interpBase: '作为本池 1.00× 参考标尺。',
        interpModelEff: '同等 API 花费下耗额约为基准的 {v}×（更省额度）。',
        interpModelHeavy: '同等 API 花费下耗额约为基准的 {v}×（更费额度）。',
        interpModelNeutral: '耗额速率与基准基本一致（~{v}×）。',
        interpModelUnfit: '沿用 API 标价 1.00×（开启 M 后拟合）。',
        interpCacheCheap: '缓存读取约按 API 缓存价的 {v}× 扣额（更省额度）。',
        interpCacheExpensive: '缓存读取约按 API 缓存价的 {v}× 扣额（折扣低于 API）。',
        interpCacheNeutral: '缓存读取扣额与 API 定价基本一致（~{v}×）。',
        interpCacheUnfit: '沿用 API 缓存折扣（开启 C 后拟合）。',
        interpOutExpensive: '输出 / 思考约按 API 输出价的 {v}× 扣额（更费额度）。',
        interpOutCheap: '输出 / 思考约按 API 输出价的 {v}× 扣额（更省额度）。',
        interpOutNeutral: '输出与输入扣额比例基本符合 API 定价（~{v}×）。',
        interpOutUnfit: '沿用 API 输出比例（开启 O 后拟合）。',
        trialNotAdopted: '未采纳 · 试算 {val}{clamped}（{reason}）',
        trialReasonWorse: '误差 ±{trial}pp 高于基准 ±{base}pp',
        trialReasonMarginal: '误差 ±{trial}pp 较基准 ±{base}pp 改善不明显',
        trialReasonChi2: '整体拟合改善未达到采纳门槛',
        promoNoteFollow: '提示：本周期内促销模型尚未跨越调价点，暂无法独立辨识订阅是否跟随促销折扣，当前按「跟随 API 促销价」假设校准。',
        promoNoteList: '提示：本周期内促销模型尚未跨越调价点，暂按「标准原价（不跟随促销）」假设校准。',
        residualTitle: '实测 vs 预测残差 (pp)',
        residualNoData: '当前周期分段拟合数据不足。',
        residualSummary: '{l0} ±{mae0}pp → {cur} ±{mae1}pp ({metric})',
        residualBaseOnly: '{base} ±{mae0}pp ({metric})',
        legendObs: '实测',
        legendBase: '基准预测',
        legendCur: '{lvl} 预测',
        legendHuber: 'Huber 降权',
        segTipTitle: '区间 #{idx} · 花费 {usd}',
        segTipObs: '实测消耗: {v}pp',
        segTipBase: '基准预测: {v}pp (误差 {err}pp)',
        segTipCur: '{lvl} 预测: {v}pp (误差 {err}pp)',
        segTipMerged: '合并了 {n} 个原始间隔',
        segTipDownweighted: 'Huber 已降权（疑似滞后跳变）',
        rail5hIdle: '5h 满额待激活（下次请求起算）',
        rail5hNewCycle: '新 5h 段已耗 {usd}',
        rail5hBound: '5h 受限',
        rail7dBound: '7d 受限',
        rail5hEstCap: '/ ~{usd}',
        drillCycleBtn: '筛选',
        drillCycleTitle: '将顶部全局时间范围设为该周期起止时间',
        couplingLabel: '5h/7d 比例',
        couplingVal: '5h ≈ {pct}% × 7d',
        couplingUsd: '(~{usd})',
        couplingSrcObs: '同窗实测 {n} 组',
        couplingSrcManual: '手动设定',
        couplingSrcInd: '独立估算',
        couplingSrcNone: '待双窗采样',
        couplingHelp: '同一时间段内 5h 与 7d 消耗的加权费用完全一致，因此 5h/7d 池价比 = Δ7d / Δ5h，不受 API 定价和模型权重误差影响。\n学到比例后，可直接复用 7d 权重实时推算 5h 剩余额度。',
        couplingEditBtn: '微调',
        couplingInputLabel: '5h 占 7d (%)',
        couplingResetAuto: '恢复自动',
        couplingErrRange: '请输入 1 ~ 100 之间的比例百分比',
        histFilterAll: '全部',
        showAll5hOlder: '展开剩余 {n} 个 5h 周期'
      },
      settings: {
        title: '面板设置',
        closeTitle: '关闭设置',
        langSection: '界面语言',
        langDesc: '即时切换中英文界面（支持 ?lang=en 临时覆盖）',
        generalSection: '刷新与采集控制',
        autoRefreshName: '自动刷新间隔',
        autoRefreshDesc: '仅在面板可见时按间隔轮询；最小化或切走标签页自动零开销暂停',
        autoRefreshHelp: '控制侧边栏处于可见状态时的自动刷新周期。\n面板隐藏或切到后台时自动暂停轮询，避免无意义 CPU/磁盘占用；选「关」则仅手动刷新。',
        modulesSection: '模块开关与排序',
        moveUp: '上移',
        moveDown: '下移',
        toggleModuleTitle: '启用或关闭此模块',
        sourcesSection: '数据源与本地索引',
        sourcesHelp: '所有数据均以 SQLite 只读模式（mode=ro）扫描本地会话库，不修改原库也不上传任何远程服务器。\n勾选对应数据源后，全局分析模块与索引重建将聚合所选来源。',
        desktopName: 'Antigravity 桌面端',
        desktopDesc: '只读扫描 conversations/*.db（{n} 个库）',
        cliName: 'Antigravity CLI',
        cliDesc: '只读扫描 antigravity-cli/conversations/*.db（{n} 个库）',
        indexedTurns: '已索引轮次: {n}',
        lastIndexed: '上次索引: {time}',
        rebuildHint: '重建索引仅清理缓存，完整保留额度对齐记录。',
        rebuilding: '重建中…',
        rebuildBtn: '重建索引',
        rebuildDone: '重建完成：扫描 {dbs} 个库，耗时 {ms}ms',
        rebuildFail: '重建失败: {msg}',
        pricingSection: '定价表管理',
        promoBadge: '促销价',
        defaultAnchorsNote: '默认基准锚点 (1.00×): {list}',
        defaultsPath: '离线默认配置文件 (pricing_defaults.json)',
        builtinDefaults: '内置默认表',
        overridesPath: '用户覆写配置文件 (pricing_overrides.json)',
        autoSyncName: '自动同步远程公开定价',
        autoSyncDesc: '每 24h 从 LiteLLM / OpenRouter 更新公开参考单价',
        autoSyncHelp: '开启后每 24 小时从公开的 LiteLLM / OpenRouter 定价 JSON 拉取最新参考单价。\n关闭时完全离线运行，仅使用内置默认值与本地 overrides 覆写。',
        lastSynced: '上次同步: {time}',
        neverSynced: '尚未同步',
        syncing: '同步中…',
        syncBtn: '立即手动刷新定价',
        syncOk: '同步成功，已匹配 {n} 个模型',
        syncOkFiltered: '同步成功：扫描远端 {total} 条，已匹配保留 {n} 个相关模型',
        syncErr: '同步异常: {msg}',
        syncFail: '同步失败: {msg}',
        collapsePricing: '收起模型单价表',
        expandPricing: '展开模型单价表与自定义覆写',
        loadingPricing: '正在加载定价表…',
        restoreDefault: '恢复默认',
        saveOverride: '保存覆写',
        restoreFail: '恢复默认失败: {msg}',
        saveFail: '保存覆写失败: {msg}',
        thThreshold: '长上下文阈值',
        thThresholdPlaceholder: '留空表示无',
        thInAbove: '超阈值 Input ($/1M)',
        thOutAbove: '超阈值 Output ($/1M)',
        thCacheAbove: '超阈值 Cache Read ($/1M)'
      },
      update: {
        sectionTitle: '版本与自动更新',
        pillLabel: '↑ v{ver}',
        pillTitle: '发现新版本 v{ver}，点击查看更新详情',
        popTitle: '新版本可用',
        upToDate: '已是最新版本',
        installGit: 'Git 安装',
        installTarball: '独立安装',
        installBuiltin: '内置插件',
        modeLabel: '更新策略',
        modeHelp: '自动更新：每 6h 检查 GitHub Releases，发现新版自动下载校验，点击重启或闲置/重开面板时无感生效。\n仅提醒：只显示新版徽标，点击后手动更新。\n关闭：完全离线，不发起更新检查。',
        manualOnlyBadge: '可选小更新',
        manualOnlyNote: '该版本已由发布者标记为可选小更新，不会自动推送或打扰顶栏；如需升级可在此手动点击更新。',
        modeAuto: '自动更新',
        modeNotify: '仅提醒',
        modeOff: '关闭',
        checkBtn: '检查更新',
        checking: '检查中…',
        applyBtn: '一键更新并重启',
        restartBtn: '立即重启应用 v{ver}',
        applying: '正在准备更新…',
        rollbackBtn: '回滚至 v{ver}',
        rollingBack: '正在回滚…',
        skipBtn: '忽略此版本',
        viewGithub: 'GitHub 详情',
        copyCmd: '复制更新命令',
        stagedReady: '已通过预检与烟雾测试，可随时重启生效（不点也会在下次重开面板时自动应用）',
        staging: '正在后台下载并校验更新包…',
        hostRestartNote: '本版本更新了 sidecar.json，应用后需重启 Antigravity 使新配置完全生效。',
        restartingBanner: '正在应用 v{ver} 并重启 AGY Lens 面板…',
        rollingBackBanner: '正在回滚至 v{ver} 并重启面板…',
        reopenFallback: '更新已就绪（v{ver}），请关闭并重新打开 AGY Lens 面板即可生效。',
        justUpdatedBanner: '已自动更新至 v{to}（来自 v{from}）',
        mismatchBanner: '检测到磁盘插件已更新至 v{disk}，请刷新面板以同步版本。',
        reloadBtn: '刷新面板',
        ackBtn: '知道了',
        lastChecked: '上次检查: {time}',
        neverChecked: '尚未检查',
        failedWarn: '上次尝试升级 v{ver} 失败并已自动保护回滚，请查看原因或手动重试。',
        noNotes: '暂无 Release Notes 摘要，可前往 GitHub 查看完整变更。',
        blocked: {
          dirty_git: '当前 Git 目录有未提交修改，已跳过自动覆盖以保护本地改动。',
          non_main_branch: '当前不在 main 分支，已跳过自动更新。',
          custom_remote: '远程仓库非官方源，已跳过自动更新。',
          git_unavailable: '当前环境未检测到 git 命令，无法自动拉取 Git 仓库。',
          git_locked: '检测到 .git/index.lock，请稍后再试。',
          not_writable: '插件目录无写权限，无法自动替换文件。',
          builtin_plugin: '内置插件由宿主统一管理，不支持自更新。',
          standalone_cli: '当前为独立 Web / CLI 运行模式，请通过 git pull 或 npm 更新后手动重启服务。',
          git_error: '无法读取 Git 仓库状态。'
        }
      },
      accounts: {
        allAccounts: '全部账号',
        filterTitle: '按账号筛选统计、会话与额度',
        filterAria: '按账号筛选',
        switchBtn: '切号',
        switchTitle: '记录一次切号时间点（不影响当前视图筛选）',
        activeBoth: '当前: {name}',
        activeSplit: 'CLI: {cli} · IDE: {desktop}',
        defaultTag: '默认',
        archivedTag: '已归档',
        unattributed: '未归属',
        unattributedNote: '另有 {n} 条缺少有效时间戳的历史 turn 归为“未归属”（仅在“全部账号”视图下可见，不会混入任一账号）。',
        popTitle: '记录切号时间点',
        currentActive: '当前生效账号',
        targetAccount: '切换目标账号',
        scopeLabel: '生效范围',
        scopeAll: '全部 (CLI + IDE)',
        scopeCli: '仅 CLI',
        scopeDesktop: '仅 Desktop',
        timeLabel: '生效时间',
        timeNow: '现在',
        timeCustom: '自定义补录',
        noteLabel: '备注（可选）',
        notePlaceholder: '例如：主号 5h 见底，切小号继续',
        previewBtn: '预览影响',
        previewing: '计算中…',
        previewSummary: '将重新归属 {turns} 条已有 turn（涉及 {convs} 个会话）。',
        previewZero: '不影响已有 turn，将从该时间点起生效于后续新对话。',
        saveSwitchBtn: '记录切号',
        saving: '保存中…',
        noSwitchYet: '尚无切号记录（默认归属 Default）',
        activeFrom: '自 {time} 起',
        overrideBadge: '手动指定',
        sessionAccTitle: '点击修改本会话归属或从本会话起点切号',
        reassignLabel: '本会话归属',
        autoByTimeline: '自动（按切号时间轴）',
        applyOverride: '应用',
        startSwitchLabel: '从本会话起点切号（{time} · {src}）',
        startSwitchBtn: '设为切号起点',
        quotaAllOverview: '全部账号独立额度总览',
        quotaAllHint: '多账号额度严格隔离，不跨号合并计算。点击任一账号卡片进入该账号的完整校准与历史；也可直接在下方为指定账号记录快照。',
        quotaNoAnchors: '暂无额度快照',
        quotaDrillDown: '点击查看校准 →',
        bestBothPill: '余量最充裕',
        bestGeminiPill: 'Gemini 充裕',
        best3pPill: '3P 充裕',
        switchHintEmail: '检测到 CLI 登录账号（{email}）对应「{suggested}」，但当前切号记录仍为「{current}」。是否补记切号？',
        switchHintReset: '检测到 /usage 返回的 {pool} 重置时间与「{suggested}」吻合（当前记录为「{current}」），已跳过误写。是否忘记切号？',
        switchHintApply: '补记切号到 {acc}',
        switchHintDismiss: '忽略',
        syncSkippedMismatch: '疑似已切号到「{acc}」，已暂停写入以免串号，请确认上方切号提示。',
        quotaFormAccount: '所属账号',
        quotaNearSwitchWarn: '注意：此快照时间距切号点（{acc} · {time}）仅 {min} 分钟，请确认快照确实属于「{logged}」。',
        collapseBtn: '收起',
        sectionTitle: '多账号与切号标注',
        sectionHelp: '纯本地手动标注，绝不读取 OAuth 凭据或宿主日志。通过切号时间轴将不同时间段的 CLI / Desktop 使用记录与额度严格隔离；重建索引时完整保留。',
        singleHint: '当前为单账号静默模式，顶部不会显示多余控件。添加第 2 个账号后将自动开启账号筛选、一键切号与独立额度对齐。',
        addTitle: '添加账号',
        nameLabel: '账号名称',
        namePlaceholder: '例如：Ultra 小号 / 工作号',
        colorLabel: '标识色',
        noteOptional: '备注（可选）',
        noteFieldPlaceholder: '例如：个人 Ultra 订阅',
        renameDefaultLabel: '同时将现有 Default 重命名为（可选，避免后续混淆）',
        renameDefaultPlaceholder: '例如：Ultra 主号',
        addToggleBtn: '+ 添加账号',
        manageAccounts: '管理账号与切号时间轴…',
        addBtn: '添加账号',
        adding: '添加中…',
        archiveBtn: '归档',
        restoreBtn: '恢复',
        mergeBtn: '合并',
        mergeTitle: '合并账号「{name}」',
        mergeTarget: '并入目标账号',
        mergeAnchorLabel: '已有额度锚点处理',
        mergeAnchorReassign: '全部转入目标账号',
        mergeAnchorDelete: '仅删除该账号锚点',
        mergeWarn: '切号记录与会话手动归属将统一改写至目标账号，确保历史区间不会意外滑回其他账号。此操作不可撤销。',
        mergeConfirmBtn: '确认合并',
        switchesTitle: '切号时间轴 ({n})',
        switchesEmpty: '暂无切号记录。点“记录切号 / 补录”即可从任意时间点开始分账。',
        backfillBtn: '记录切号 / 补录',
        deleteSwitch: '删除',
        errNameRequired: '请输入账号名称',
        errInvalidTime: '请选择有效的生效时间',
        savedMsg: '已保存'
      },
      autoQuota: {
        sectionTitle: '自动额度对齐',
        enableLabel: '启用自动对齐',
        disclosureTitle: '工作原理与风险说明',
        disclosure: '开启后，AGY Lens 会在满足间隔与活跃阈值时，调用本机官方 agy CLI 执行 agy -p "/usage" --output-format json 获取高精度剩余额度（0 模型消耗、不新建会话、不读取 OAuth 凭据、不探测内部接口）。理论上与人工在终端运行 /usage 等价，但任何自动化触发均无法保证 100% 零风险，请按需开启。',
        providerLabel: '对齐方式',
        providerAgyCli: '官方 agy CLI (/usage JSON)',
        intervalLabel: '最短间隔',
        minTurnsLabel: '新增轮次 ≥',
        minSpendLabel: '新增等价费 ≥ ($)',
        gateHelp: '需同时满足“最短间隔 + 新增轮次 + 新增等价费”三项条件才在后台自动对齐；闲置期间零调用。',
        include5hLabel: '同时记录 5h 窗口',
        include5hDesc: '默认开启：每次同步顺带记录 5h 窗口（0 额外调用），用于双周期联动推算',
        accountBindLabel: 'CLI 归属账号',
        accountBindTimeline: '跟随 CLI 切号时间轴',
        cliPathLabel: '自定义 agy 路径（可选）',
        cliPathPlaceholder: '留空自动检测，或填绝对路径',
        cliReady: 'CLI 就绪',
        cliMissing: '未检测到 agy CLI',
        cliAuthErr: 'agy CLI 未登录或会话失效，请在终端运行一次 agy 登录',
        cliNetErr: '网络或代理连接失败，请检查代理或网络设置',
        cliTimeoutErr: 'agy /usage 执行超时',
        cliParseErr: '未能解析 agy /usage 输出格式',
        installTitle: '需要安装并登录官方 agy CLI',
        installStep1: '1. 在 {shell} 中运行以下命令安装（仅复制，不在后台自动执行）：',
        installStep2: '2. 安装完成后在终端运行一次 agy 完成登录，再点击“重新检测”。',
        copyCmdBtn: '复制命令',
        docsLink: '官方安装文档 ↗',
        recheckBtn: '重新检测',
        rechecking: '检测中…',
        syncNowBtn: '立即对齐',
        syncingBtn: '对齐中…',
        lastSyncedAt: '上次对齐：{time}',
        neverSynced: '尚未对齐',
        progressLine: '当前累计：{turns}/{minTurns} 轮 · {spend}/{minSpend}',
        cooldownWait: '冷却剩余 {dur}',
        gateReady: '已达阈值，下次刷新自动对齐',
        gateNearSwitch: '距切号点不足 5 分钟，暂缓自动对齐',
        syncOkInserted: '已写入 {n} 条高精度快照',
        syncOkUnchanged: '额度无变化，已跳过重复写入',
        syncOkInsertedAcc: '已写入 {n} 条高精度快照（{acc}）',
        syncOkUnchangedAcc: '额度无变化，已跳过重复写入（{acc}）',
        syncNowTargetTip: '对齐当前 CLI 绑定账号：{acc}',
        targetAccPrefix: '目标：{acc}',
        badgeAuto: '自动',
        badgeAutoTitle: '由官方 agy CLI 自动对齐写入',
        quotaBarOff: '自动对齐：关',
        quotaBarGoSettings: '去设置',
        quotaBarOn: '自动 {h}h',
        quotaBarWarn: 'CLI 未就绪',
        quotaBarTip: '间隔 ≥{h}h · 累计 {turns}/{minTurns} 轮 · {spend}/{minSpend} · 上次：{last}',
        quotaBarTipAcc: '目标：{acc} · 间隔 ≥{h}h · 累计 {turns}/{minTurns} 轮 · {spend}/{minSpend} · 上次：{last}'
      }
    },
    en: {
      common: {
        help: 'Help',
        readFailed: 'Load failed',
        unknownModel: 'Unknown model',
        unknownWorkspace: 'Unknown workspace',
        unknownPool: 'Unknown pool',
        unknown: 'Unknown',
        turns: 'turns',
        justNow: 'just now',
        secAgo: '{n}s ago',
        minAgo: '{n}m ago',
        hrAgo: '{n}h ago',
        dayAgo: '{n}d ago',
        all: 'All',
        cancel: 'Cancel',
        edit: 'Edit',
        delete: 'Delete',
        close: 'Close',
        copied: 'Copied!',
        copyFailed: 'Copy failed'
      },
      header: {
        freshnessTitle: 'Data freshness status',
        preparing: 'Ready',
        refreshing: 'Syncing',
        error: 'Error',
        paused: 'Paused',
        manual: 'Manual',
        pending: 'Pending',
        refreshIntervalTitle: 'Auto-refresh interval (pauses automatically when pane is hidden)',
        refreshIntervalAria: 'Auto-refresh interval',
        off: 'Off',
        refreshNow: 'Refresh now',
        settingsTitle: 'Panel settings',
        themeToggleTitle: 'Toggle light / dark theme',
        readonlyTitle: 'Read-only mode: write operations and background sync are disabled',
        readonlyBadge: 'Read-Only',
        switchSessionAria: 'Switch conversation',
        matrixPopoverAria: 'Matrix cell details',
        updatePopoverAria: 'Update details',
        rangeGroupAria: 'Global time range',
        rangeToday: 'Today',
        rangeAll: 'All',
        rangeCustom: 'Custom',
        fromDateAria: 'Start time',
        toDateAria: 'End time',
        apply: 'Apply',
        sourcesBadgeTitle: 'Click to configure data sources',
        sourcesBoth: 'Desktop + CLI',
        sourcesDesktop: 'Desktop only',
        sourcesCli: 'CLI only',
        sourcesNone: 'No sources',
        emptyTitle: 'All modules disabled',
        emptyDesc: 'Enable Live Context, Cache Diagnostics, IO Flow, Model Cost, Calendar Heatmap, Cache Observatory, or Quota Budget in Settings.',
        openSettings: 'Open Settings',
        configLoadErr: 'Failed to load config, using defaults: {msg}',
        configSaveErr: 'Failed to save settings: {msg}',
        refreshFailed: 'Refresh failed'
      },
      source: {
        desktop: 'Desktop',
        cli: 'CLI'
      },
      pricingSrc: {
        default: 'Default',
        remote: 'Remote',
        override: 'Override',
        unpriced: 'Unpriced'
      },
      modules: {
        'live-context': {
          title: 'Live Context',
          desc: 'Active session model, auto-compact ceiling bar & context breakdown',
          setHelp: 'What it shows: Active conversation context usage, Auto-Compact ceiling, and per-category token breakdown.\nWhen to enable: Keep ON to watch when long threads approach auto-compaction.\nScan scope: Single active conversation SQLite DB (read-only, minimal overhead).',
          headHelp: 'Bar ceiling tracks the model Auto-Compact threshold (not the raw max context window).\nMarkers sit at 55% (caution) and 80% (high pressure); nearing the ceiling triggers auto-summarization.'
        },
        'cache-diagnostics': {
          title: 'Prompt Cache Diagnostics',
          desc: 'Latest turn & cumulative cache hit rate, cold starts & turn trajectory',
          setHelp: 'What it shows: Last-turn and session cumulative Prompt Cache hit ratio, cold-start/drop markers, and savings.\nWhen to enable: Enable to monitor prefix cache stability inside the active session.\nScan scope: Single active conversation SQLite DB (read-only).' ,
          headHelp: 'Cache Hit % = cacheRead / (cacheRead + uncachedIn).\nCache Savings USD = cacheRead tokens × (standard input price - cache read price), measured against an uncached baseline.'
        },
        'io-flow': {
          title: 'Input/Output & Token Flow',
          desc: 'Uncached In / Cache Read / Thinking / Visible Output ratio & TTFT',
          setHelp: 'What it shows: Token mix across Uncached In, Cache Read, Thinking, and Visible Output plus TTFT/generation latency.\nWhen to enable: Use to inspect reasoning overhead or response latency.\nScan scope: "Session" reads the single active DB; "Global" queries the local historical index.',
          headHelp: 'Splits tokens into 4 buckets: Uncached In, Cache Read, Thinking Out, and Visible Out.\nTTFT = average Time To First Token; Gen = average streaming generation duration.'
        },
        'model-cost': {
          title: 'Models & API-Eq. Cost',
          desc: 'Usage by model & workspace, >200k long-context tiering & cache savings',
          setHelp: 'What it shows: API-equivalent cost breakdown by model and workspace, cache savings, and >200k long-context turn counts.\nWhen to enable: Use to audit token spend across projects and models.\nScan scope: Local historical SQLite index filtered by the selected range & sources.',
          headHelp: 'API-eq. estimates compute value using public API list prices (not actual subscription billing).\nModels with >200k tiered pricing automatically switch to above-threshold rates on qualifying turns.'
        },
        'calendar-trends': {
          title: 'Calendar Heatmap & Trends',
          desc: 'Active streak, 14-day sparkline & interactive day drill-down',
          setHelp: 'What it shows: Consecutive active days, Today vs 7d average, 14-day sparkbars, and a clickable calendar heatmap.\nWhen to enable: Turn ON to review daily cadence or drill into past sessions by date.\nScan scope: All indexed dates in the local historical SQLite index.',
          headHelp: 'Cell colors map active (non-zero) days into 4 intensity levels via Q1/Q2/Q3 quartiles.\nClick any day cell to drill down into that day’s conversations and API-eq. cost.'
        },
        'cache-observatory': {
          title: 'Global Cache Observatory',
          desc: 'Cross-session Model × Idle-Gap hit decay, unexpected 0% misses & boundary cuts',
          setHelp: 'What it shows: Cross-session Model × Idle-Gap hit matrix, log-scale gap scatter plot, top anomalies, and anonymized issue report.\nWhen to enable: Turn ON when diagnosing TTL decay, model-specific cache drops, or routing misses (OFF by default).\nScan scope: Consecutive turn pairs across the local historical index within the selected range.',
          headHelp: 'Idle Gap = cur.createdAt - prev.completedAt; Start Gap = cur.createdAt - prev.createdAt.\nUnexpected 0% Miss: prev hit ≥70% (same model, uncompacted) drops to 0 cacheRead.\nBoundary Cut: prev hit ≥70% drops to <40% with cacheRead in 5k–28k.\nBounce-Back: next turn immediately recovers ≥70% hit, indicating transient miss rather than prefix drift.'
        },
        'request-speed': {
          title: 'Request Log & Speed',
          desc: 'Paginated request log, TTFT, Decode & E2E TPS, and period averages/totals',
          setHelp: 'What it shows: On-demand paginated request log (input, cache hit, output, TTFT, TPS, pure API-eq. cost) plus per-model and per-period averages & totals.\nWhen to enable: Turn ON to inspect individual request costs/latency or track model throughput over time.\nScan scope: Summary reuses active range analytics; paginated details query on demand only when expanded.',
          headHelp: 'All costs use pure 3-tier API rates (never multiplied by quota calibration factors).\nShows both Decode TPS (output / gen time) and End-to-End TPS (output / total time), with an orthogonal aggregation switch between Token-Weighted and Per-Request P50.'
        },
        'quota-budget': {
          title: 'Quota & Cycle Budget',
          desc: 'Manual 2-decimal remaining % anchors with 95% CI cycle budget inversion',
          setHelp: 'What it shows: Tracks manual remaining % anchors (up to 2 decimals) and inverts implied cycle budget + pace ratio.\nWhen to enable: Turn ON to calibrate 5h/7d subscription pools against API-eq. spend (OFF by default).\nScan scope: Local quota_anchors table + indexed spend between anchor timestamps.',
          headHelp: 'Input precision step (e.g., 94.25% -> 0.01% step, ±0.005% error radius) bounds Δu interval width.\nMultiple Δu segments are weighted to estimate implied total pool USD and its 95% confidence interval.'
        }
      },
      ctx: {
        noActive: 'No active session',
        noData: 'No context telemetry yet for this conversation (appears after first turn).',
        warn55: '55% caution mark',
        warn80: '80% high-pressure mark',
        turnsDur: 'Turns: {turns} · Dur: {dur}',
        nearCompact: 'Near compact ceiling',
        markers: '55% / 80% markers',
        nearWarnBanner: '⚠ Context is nearing the auto-compact ceiling (≥75%); summarization or prefix recompute may trigger soon.',
        uncategorized: 'Uncategorized',
        chartAria: 'Context composition stacked bar',
        noBreakdown: 'No detailed context breakdown available (captured on latest turn only).',
        lastReply: 'Last reply {time} · {age} ago',
        freshHot: 'Cache likely warm',
        freshWarn: 'May be decaying',
        freshCold: 'Likely expired',
        freshPrevCold: 'Prev turn cold',
        freshTipEmpirical: 'Based on {total} follow-ups for {scope} in last {hours}h ({bucket} bucket: {n} turns, {keep}% keep rate, {hit}% token hit).',
        freshTipNeighbor: 'Based on {total} follow-ups for {scope} in last {hours}h ({bucket} bucket sparse; inferred from {refBucket} at {keep}% keep rate).',
        freshTipPrior: 'Insufficient samples in last {hours}h; using heuristic baseline (<5m warm / 5–15m caution / >15m likely expired).',
        freshTipPrevCold: 'The latest turn had 0% cache hit (cold start); next turn depends on whether its prefix stayed cached.',
        freshScopeAll: 'all models'
      },
      reqSpeed: {
        tabRequests: 'Requests',
        tabSpeed: 'Speed & Periods',
        aggWeighted: 'Token-Weighted',
        aggWeightedShort: 'Weighted',
        aggP50: 'Per-Req P50',
        aggSettingName: 'TPS Aggregation Mode',
        aggSettingDesc: 'Applies orthogonally to both Decode TPS and End-to-End TPS summaries',
        aggSettingHelp: 'Token-Weighted (sum(out) / sum(s)): Immune to tiny-response outliers; reflects true throughput.\nPer-Req P50: Computes TPS per request then takes the median; reflects typical single-turn feel.',
        kpiRequests: 'Requests',
        kpiTtft: 'TTFT',
        kpiTps: 'TPS Gen/E2E',
        kpiOutCost: 'Output / API $',
        kpiTtftSub: 'P50 {p50} · Avg {avg}',
        kpiOutSub: 'Out {out} · Avg {avgCost}',
        latestPrefix: 'Latest',
        emptyRange: 'No requests found for the selected range & account.',
        filterAllModels: 'All Models',
        filterAllSources: 'All Sources',
        flagCold: '0% Miss Only',
        flagSlow: 'Slow ≥15s',
        sortTime: 'Time',
        sortCost: 'Cost',
        sortTtft: 'TTFT',
        sortTps: 'Decode TPS',
        sortE2eTps: 'E2E TPS',
        sortTokens: 'Tokens',
        colTime: 'Time / Model',
        colTokens: 'In / Cache / Out',
        colSpeed: 'TTFT / TPS',
        colCost: 'API Eq.',
        hitShort: 'Hit',
        inShort: 'In',
        outShort: 'Out',
        ttftShort: 'TTFT',
        genShort: 'Gen',
        e2eShort: 'E2E',
        lowConfTip: 'Generation time <50ms (ultra-short reply); decode TPS omitted as low-confidence',
        detailSession: 'Session',
        detailWorkspace: 'Workspace',
        detailReqId: 'Request ID',
        detailInSplit: 'Input split: Uncached {uncached} · Cache {cache} ({hit}%) · Total {tot}',
        detailOutSplit: 'Output split: Think {think} · Visible {vis}',
        tokensTripleTip: 'Uncached In / Cache Read / Total Out',
        detailTiming: 'Timing: TTFT {ttft} · Gen {gen} · Total {tot}',
        detailSaved: 'Cache saved {saved}',
        pageSummary: '{total} total · Page {page}/{pages}',
        prevPage: 'Prev',
        nextPage: 'Next',
        perPage: '{n}/page',
        loadingPage: 'Loading requests…',
        noMatchingReqs: 'No requests match the current filters.',
        summaryTotals: 'Totals',
        summaryAverages: 'Averages & Percentiles',
        statTotalReq: 'Total Requests',
        statTotalTokens: 'Total Tokens',
        statTotalOut: 'Total Output',
        statTotalCost: 'Total API Cost',
        statCacheSaved: 'Total Cache Saved',
        statAvgCost: 'Avg Cost / Req',
        statAvgOut: 'Avg Output',
        statTtftDist: 'TTFT P50 / Avg / P95',
        statDecodeTps: 'Decode TPS',
        statE2eTps: 'E2E TPS',
        byModelTitle: 'Speed & Cost by Model',
        modelColReq: 'Reqs',
        modelColTtft: 'TTFT (P50/Avg)',
        modelColTps: 'Gen / E2E TPS',
        modelColCost: 'Total / Avg',
        periodTitle: 'Period Stats (Averages & Totals)',
        periodColTime: 'Period',
        periodColVol: 'Reqs / Tokens',
        periodColSpeed: 'TTFT / Gen·E2E TPS',
        periodColCost: 'Total / Avg',
        periodNoData: 'No period data available.'
      },
      cache: {
        noDataBadge: 'No data',
        noDataBody: 'No Prompt Cache telemetry for this session yet.',
        coldBadge: 'Cold start',
        hitBadge: 'Hit {pct}',
        lastTurn: 'Last Turn',
        hitSub: '{n} hit',
        sessionTotal: 'Session',
        cacheSaved: 'Saved',
        vsUncached: 'vs uncached',
        noTrajectory: 'No per-turn cache trajectory yet.',
        recentTitle: 'Last {n} turns input composition',
        legendCacheRead: 'Cache Read',
        legendUncached: 'Uncached',
        legendCold: 'Cold',
        legendDrop: 'Drop',
        chartAria: 'Per-turn cache hit bar chart',
        tipHit: 'Hit ratio',
        tipCold: ' [Cold start]',
        tipDrop: ' [Cache drop]'
      },
      io: {
        scopeSession: 'Session',
        scopeGlobal: 'Global',
        noSession: 'No token flow recorded for this session yet.',
        noGlobal: 'No token flow recorded in the selected range.',
        barAria: 'Token flow ratio bar',
        uncachedShort: 'Uncached',
        cacheReadShort: 'Cache Read',
        thinkingShort: 'Thinking',
        visibleShort: 'Visible',
        uncachedFull: 'Uncached Input',
        cacheReadFull: 'Cache Read',
        cacheWriteNote: '(write {n})',
        thinkingFull: 'Thinking Output',
        visibleFull: 'Visible / Total Output',
        latencyRow: 'Avg Latency (TTFT / Gen)',
        longCtxPill: '>200k long ctx {n} turns',
        unpricedPill: 'Unpriced {n} turns'
      },
      cost: {
        badge: 'API-eq.',
        noData: 'Loading or no usage data yet.',
        savedPill: 'Saved {usd}',
        longCtxPill: '>200k {n}t',
        unpricedPill: 'Unpriced {n}t',
        emptyRange: 'No model spend in the selected range.',
        byModel: 'Models ({n})',
        bySession: 'Sessions ({n})',
        byWorkspace: 'Workspaces ({n})',
        sortCost: 'Cost',
        sortTokens: 'Tokens',
        sortTurns: 'Turns',
        sortCache: 'Cache%',
        modelSub: '{turns} turns · {tok} tok · Cache {cache}',
        sessionSub: '{turns}t · Peak {peak} · Cache {cache}',
        inspectSession: 'Inspect →',
        pinnedSessionNote: 'Inspecting selected session',
        backToLiveSession: 'Back to live',
        wsSub: '{turns} turns · {tok} tok'
      },
      cal: {
        badge: 'Trends',
        noData: 'No calendar trend data yet.',
        streak: '{n}d streak',
        no7dBase: 'No 7d baseline',
        vs7d: '{delta} vs 7d avg',
        todayPrefix: 'Today',
        avg7dPrefix: '/ 7d avg',
        sparkAria: '14-day spend sparkbars',
        metricCost: 'API-eq. $',
        metricTokens: 'Tokens',
        metricTurns: 'Turns',
        less: 'Less',
        more: 'More',
        heatmapAria: 'Daily usage calendar heatmap',
        drillHint: 'Click any day cell to drill down into conversations and cost for that day.',
        loadingDay: 'Loading {date} details…',
        unnamedSession: 'Untitled session',
        noConvsDay: 'No conversations recorded on this date.',
        dayLabels: { mon: 'Mon', wed: 'Wed', fri: 'Fri' },
        monthLabel: (m) => ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m] || `${m + 1}`,
        tipCost: 'Cost',
        tipTurns: 'Turns'
      },
      obs: {
        badgeOk: 'Follow-up {pct}',
        badgeMiss: '{n} 0%-misses',
        noDataBadge: 'No data',
        noDataBody: 'No multi-turn cache transition data in the selected range.',
        kpiFollowHit: 'Follow-up Hit %',
        kpiFollowSub: '{n} follow-up turns',
        kpiFullMiss: 'Unexpected 0% Misses',
        kpiBounceSub: '{n} bounce-backs',
        kpiBoundaryCut: 'Boundary Cuts',
        kpiBoundarySub: '{sw} switch · {cmp} compact',
        kpiPenalty: 'Miss Penalty',
        kpiWastedSub: '{tok} wasted',
        matrixTitle: 'Model × Idle-Gap Matrix',
        matrixSub: 'Excl. Turn-0 cold starts · cell shows hit %',
        matrixLegend: 'Primary: {primary}{sub} · Hover preview / Click to pin',
        matrixLegendSub: ' · Sub: {subs}',
        matrixCfgTitle: 'Matrix Metrics',
        matrixReset: 'Reset',
        matrixColMetric: 'Metric',
        matrixColPrimary: 'Primary',
        matrixColSub: 'In-Cell',
        matrixPrimaryTag: 'Main',
        matrixSubTag: 'Sub',
        matrixCfgNote: 'Check any metrics to stack as in-cell rows. Switching primary keeps the previous primary as a sub-row. All metrics appear in the detail card.',
        gapBtnLabel: 'Gaps · ≤{max}',
        gapCfgTitle: 'Idle-Gap Breakpoints',
        gapPresetsLabel: 'Preset Breakpoints (toggle to apply)',
        gapCustomLabel: 'Custom Breakpoint (s / m / h)',
        gapCustomPlaceholder: 'e.g. 45s, 3m, 45m, 4h',
        gapAddBtn: 'Add',
        gapCustomTags: 'Custom:',
        gapPreviewLabel: 'Buckets ({n}):',
        gapCfgNote: 'Left of min becomes <=min, right of max becomes >max, adjacent pairs form middle intervals (1–12 breakpoints).',
        gapErrInvalid: 'Invalid duration — use e.g. 45s, 3m, 45m, 2h (1s to 24h)',
        gapErrMinOne: 'Keep at least 1 breakpoint',
        gapErrMax: 'Maximum 12 breakpoints allowed; uncheck one first',
        metricFull: {
          keepRate: 'Cache Keep Rate',
          weightedHit: 'Token Hit Ratio',
          avgCost: 'Avg Cost / Turn',
          totalCost: 'Bucket Total Cost',
          missPenalty: 'Miss Penalty',
          turns: 'Follow-up Turns'
        },
        metricShort: {
          keepRate: 'Keep %',
          weightedHit: 'Hit %',
          avgCost: '$/turn',
          totalCost: 'Cost',
          missPenalty: 'Penalty',
          turns: 'Turns'
        },
        popTurns: '{n} turns',
        popKeepRate: 'Cache Keep Rate',
        popWeightedHit: 'Token Hit Ratio',
        popTurnAvgSub: 'turn avg {pct}',
        popAnomalies: 'Anomalies',
        popAnomNone: 'None',
        popAnomFullMiss: '{n} 0%-miss',
        popAnomBoundary: '{n} cut',
        popAnomBounce: '{n} bounce',
        popAvgCost: 'Avg Cost / Turn',
        popTotalCost: 'Bucket Total Cost',
        popMissPenalty: 'Miss Penalty',
        popPerTurn: '{usd}/t',
        popCacheSaved: 'Cache Saved',
        popAvgCtx: 'Avg Input Context',
        popCacheVsIn: 'Cache Read / Input',
        popWastedTok: 'Wasted Tokens',
        popUnbucketed: 'Note: includes {n} turns without timestamps (unbucketed)',
        popPinHint: 'Click cell to pin detail card',
        popClose: 'Close',
        colModel: 'Model',
        colTotal: 'All',
        scatterTitle: 'Idle-Gap vs Hit-Rate (Log Scale)',
        filterAll: 'All',
        legendHit: 'Hit',
        legendFullMiss: '0% Miss',
        legendBoundary: 'Boundary Cut',
        legendLowHit: 'Low Hit',
        kindHit: 'Hit',
        kindFullMiss: 'Unexpected 0% Miss',
        kindBoundary: 'Boundary Cut',
        kindLowHit: 'Low Hit',
        bounceYes: 'Yes (recovered next turn)',
        bounceNo: 'No',
        bounceBadge: 'Bounce-Back',
        showAnomalies: 'Show Top Anomalies ({n})',
        hideAnomalies: 'Hide Top Anomalies ({n})',
        showWastedSessions: 'Wasted Sessions ({n})',
        hideWastedSessions: 'Hide Wasted Sessions ({n})',
        wastedSessionSub: '{turns} follow-ups · 0% miss {misses} · cuts {cuts} · hit {hit}',
        noWastedSessions: 'No sessions with cache-miss waste detected in this range.',
        inspectSession: 'Inspect →',
        copyIssue: 'Copy Issue Markdown',
        noAnomalies: 'No unexpected 0% misses or boundary cuts detected in this range.',
        noScatterPoints: 'No scatter points match the current model filter.',
        tipHitsTotal: 'Hits/Total: {hits}/{total} (Misses: {misses})',
        tipAvgHit: 'Avg Hit Ratio: {pct}',
        tipWeighted: 'Weighted Hit Ratio: {pct}',
        tipIdleGap: 'Idle Gap',
        tipStartGap: 'Start Gap',
        tipSeq: 'Prev → Cur → Next',
        tipBounce: 'Bounce-Back',
        tipPenalty: 'Wasted / Penalty',
        scatterAria: 'Idle-Gap vs Hit-Rate log scatter plot',
        scatterSliceLbl: 'Slice',
        scatterGranAll: 'All',
        scatterPrevBtn: 'Previous slice',
        scatterNextBtn: 'Next slice',
        scatterComparePrev: 'Compare prev',
        scatterCurTag: 'Current',
        scatterPrevTag: 'Previous',
        scatterFewSlices: 'Only {n} non-empty slice in this range. Expand global range to compare history.',
        viewMatrix: 'Matrix',
        viewTimeline: 'Timeline',
        viewCompare: 'Compare',
        gran1h: '1h',
        gran5h: '5h',
        gran1d: '1d',
        gran7d: '7d',
        zoneActive: '≤5m Active',
        zoneAll: 'All Gaps',
        timeModeChart: 'Trend',
        timeModeHeatmap: 'Heatmap',
        timelineLegend: 'Green: weighted hit % (hollow/dashed if n<10) · BG bars: turns · Bottom: 0%-miss %',
        timelineHitBand: 'Hit % & Volume',
        timelineMissBand: '0% Miss Rate',
        timelineFewSlices: 'Only {n} non-empty period at this granularity. Pick a finer slice or wider global range.',
        jumpRange7d: 'View 7d History',
        jumpRange30d: 'View 30d',
        sliceDetailTitle: 'Period Detail',
        sliceModelsLabel: 'Model Mix',
        colPeriod: 'Period',
        colTurns: 'Turns',
        colActiveHit: '≤5m Hit',
        colActiveMiss: '≤5m 0%-Miss',
        colOverallHit: 'All Hit',
        colPenalty: 'Penalty',
        comparePresetLatest: 'Latest {g} vs Prev',
        comparePresetPrior3: 'Latest {g} vs Prior 3',
        comparePresetRecent3: 'Last 3 Slices',
        comparePresetCustom: 'Pick 2–4',
        compareMetricKeep: 'Keep %',
        compareMetricHit: 'Token Hit %',
        comparePickHint: 'Click periods below to overlay 2–4 curves (selected {n}/4):',
        compareActiveZone: 'Active ≤5m',
        compareDeltaTitle: 'Latest vs Baseline',
        compareCopyMd: 'Copy Compare Markdown',
        compareNeedTwo: 'At least 2 non-empty periods are required to compare.',
        compareLatestSlice: 'Latest {g}',
        comparePriorSlices: 'Prior {n}',
        ctrlSliceLen: 'Slice',
        ctrlGapScope: 'Gaps',
        ctrlMetric: 'Metric',
        ctrlModel: 'Model',
        ctrlDisplay: 'View',
        ctrlCurves: 'Curves',
        allModelsOption: 'All Models ({n})',
        timelineAria: 'Time-sliced prompt cache hit and miss trend chart',
        compareAria: 'Multi-period idle-gap cache retention comparison curves',
        lowSampleTag: 'low n',
        noTimelineData: 'No time-sliced cache data matches the current model filter.'
      },
      quota: {
        remaining: 'Left',
        used: 'Used',
        paceFastBad: 'Overpace',
        paceFastWarn: 'Fast',
        paceOk: 'Healthy',
        paceLabel: 'Pace {ratio}x · {lbl}',
        cycleWindow: 'Cycle {start} → {end}',
        cycleWindowInferred: 'Inferred {start} → {end}',
        cycleExpired: 'Reset passed · log new snapshot',
        cycleExpiredNew: 'New cycle active · {usd} spent · log snapshot',
        cycleAwaiting: 'New cycle not started · log snapshot',
        prevCycleRef: 'Prev cycle ref ~{usd}',
        cycleTotalSpend: 'Cycle spent {usd}',
        originBootBadge: 'From cycle start',
        originBootHint: 'Bootstrapped from 100% cycle start (cross-device spend excluded). Log one more snapshot to switch to differential calibration.',
        cycleOriginRef: 'Full-cycle ref ~{usd}',
        resetConflictBadge: 'Reset conflict',
        resetConflictHint: 'Conflicting reset times inside this cycle; using the latest explicit entry.',
        projectedNow: 'Est. {pct}',
        spentSince: 'Since anchor {usd}',
        sinceAnchorShort: '+{usd} since anchor',
        spendBreakdownTip: 'Cycle total {cycle} · {since} since last anchor',
        emptyDesc: 'No quota anchors yet. Expand to log your remaining % (e.g. 94.25%) and estimate the implied cycle budget.',
        formTitle: 'Record Alignment Anchor',
        poolLabel: 'Quota Pool',
        pool3p: '3P',
        windowLabel: 'Window',
        win5h: '5h Window',
        win7d: '7d Cycle',
        pctLabel: 'Current Remaining (%)',
        pctPlaceholder: 'e.g. 94.25',
        pctHint: 'Supports up to 2 decimal places (e.g. 94.25); precision step is auto-detected for CI bounds.',
        resetLabel: 'Reset Countdown / Time (optional)',
        resetPlaceholder: 'e.g. 6d 23h, 3h20m, 11-28 10:30',
        resetHint: 'Supports 6d 23h / 3h20m / 11-28 10:30 / HH:MM',
        resetInheritHint: 'Leave blank to inherit {time}; enter new value for a new cycle',
        resetPreview: 'Est. reset: {time}',
        resetPreviewCycle: 'Est. reset {time}{prec} · Cycle {start} → {end} (earlier folded)',
        resetPrecHour: ' (±1h)',
        resetOutOfWindow: 'Reset time exceeds the {wt} window range — check 7d / 5h selection',
        resetBad: 'Invalid format (try 6d 23h, 3h20m, 11-28 10:30, or HH:MM)',
        captureTimeLabel: 'Captured At',
        now: 'Now',
        custom: 'Custom',
        noteLabel: 'Note (optional)',
        notePlaceholder: 'e.g. IDE settings snapshot',
        submitting: 'Saving…',
        submitBtn: 'Save Anchor',
        impliedTitle: '{pool} · {wt} Implied Budget',
        statusOk: 'High CI',
        statusLow: 'Low CI',
        statusCal: 'Calibrating',
        statusNewCycle: 'New Cycle',
        calObservedDelta: 'Delta {du}%',
        calSegCount: '{seg} segs',
        calNextHint: 'Waiting for an observable % drop — log another snapshot after more usage to estimate pool budget.',
        effDelta: 'Δ {du}% · {seg} segs · Calib {usd}',
        impliedRem: 'Est. left {usd}',
        ciOpenHigh: '[{low}, ∞)',
        mixedWarn: '⚠ High multi-model variance detected in this pool; implied budget is approximate.',
        historyTitle: 'Anchor History ({n})',
        currentHistoryTitle: 'Current 7d Cycle Anchors ({n})',
        noCurrentAnchors: 'No anchors logged in the current 7d cycle yet.',
        poolCycleNoReset: 'No reset time set (add one to bound cycle)',
        poolCycleEmptyNew: 'No snapshots in new cycle yet ({usd} spent)',
        poolCycleEmptyIdle: 'New cycle has not started yet',
        showOlderCycles: 'Show Older Cycles & Other Records ({m})',
        hideOlderCycles: 'Hide Older Cycles & Other Records ({m})',
        olderGroup7d: 'Older 7d Cycles',
        olderGroup5h: '5h Window Records',
        cycleGroupMeta: 'Spent {usd}',
        cycleGroupEst: 'Est. ~{usd}',
        precision: 'Step {step}%',
        resetAt: 'Reset {time}',
        resetInheritedTag: 'inherited',
        editResetBtn: 'Reset',
        editResetSave: 'Save',
        editResetClear: 'Clear',
        editResetCancel: 'Cancel',
        editResetPlaceholder: 'e.g. 6d 23h or 11-28 10:30',
        invalidPct: 'Enter a valid percentage between 0 and 100 (up to 2 decimals, e.g. 94.25)',
        recordFailed: 'Failed to save anchor: {msg}',
        updateFailed: 'Failed to update anchor: {msg}',
        deleteFailed: 'Failed to delete anchor: {msg}',
        subsetBase: 'Base',
        subsetM: 'Models (M)',
        subsetC: 'Cache (C)',
        subsetO: 'Output (O)',
        subsetMC: 'M+C',
        subsetMO: 'M+O',
        subsetCO: 'C+O',
        subsetMCO: 'All (M+C+O)',
        factorM: 'Models (M)',
        factorC: 'Cache (C)',
        factorO: 'Output (O)',
        factorShortM: 'M Models',
        factorShortC: 'C Cache',
        factorShortO: 'O Output',
        tagReady: 'Ready',
        tagExplore: 'Try',
        tagLocked: 'Locked',
        tagAllReady: 'M / C / O all ready',
        tagSingleModel: '1 model',
        tagLowShare: '<{minPct}% share',
        tagLowVar: 'low spread',
        tagNeedSegs: '{cur}/{req} segs',
        tagNeedAnchors: 'need 2+',
        calibBadgeHelp: 'Estimates how three factors affect real quota burn:\n• Models (M): per-model burn rate difference\n• Cache (C): whether cache reads burn less quota\n• Output (O): whether output / thinking burns more\nFalls back to base API rates when data is sparse.',
        mixEqHint: 'Current-mix eq.',
        clamped: 'clamped',
        exploratoryBadge: 'Trial',
        exploratoryTip: 'Manual trial fit (below auto threshold: {reason}). Wider variance — treat as directional.',
        stripBase: 'Base',
        stripCache: 'Cache',
        stripOutput: 'Output',
        maeStrip: 'Err ±{mae}pp',
        labTitle: 'Weight Calibration Lab',
        labSummary: 'Rec {rec} · {n} segs',
        modeAuto: 'Auto',
        modeAutoHelp: 'Automatically picks the lowest-error model among data-ready combinations.',
        modeManual: 'Manual {mode}',
        allFactorsUnlocked: 'All 3 factors have enough data — combine freely or leave on Auto.',
        exploreOnlyHint: 'Available for manual trial (below auto threshold: {reason})',
        manualFallbackHint: 'Subset {subset} is unavailable ({reason}); showing {fallback}.',
        subsetIneligible: 'insufficient segments or signal spread',
        reasonNeedAnchors: 'Need at least 2 snapshots with observable quota usage to form a calibration segment.',
        reasonMSingleModel: 'Only 1 model used in this cycle — mix 2+ models to compare per-model burn rates.',
        reasonMLowShare: 'Secondary model spend is below {minPct}%; too sparse to separate model rates.',
        reasonMLowStd: 'Model mix barely varies across segments, so individual weights cannot be separated yet.',
        reasonMNeedSegs: 'Need {need} more segments with varied model mix ({cur}/{req}) to fit model weights.',
        reasonMAutoShareOrSegs: 'Secondary model share is {sharePct}% (auto adoption needs >=10% or >=6 segments)',
        reasonCLowStd: 'Cache hit share barely varies across segments, so cache discount cannot be isolated yet.',
        reasonCNeedSegs: 'Need {need} more segments with varied cache hit share ({cur}/{req}) to estimate cache discount.',
        reasonOLowStd: 'Output share barely varies across segments, so output weight cannot be isolated yet.',
        reasonONeedSegs: 'Need {need} more segments with varied output share ({cur}/{req}) to estimate output weight.',
        reasonSubsetNeedSegs: 'Fitting {subset} together needs {need} more segments ({cur}/{req})',
        reasonSubsetCollinear: 'Factors in {subset} move together too closely to separate reliably',
        reasonSubsetLowEffDf: 'Current data signal for {subset} is still too weak',
        promoIntro: '{pct}% intro through {date}',
        smoothSegSummary: '{anchors} anchors → {segs} segs ({merged} merged)',
        smoothHuberTag: '{n} outliers softened',
        smoothTipInfo: 'Merges tiny settlement-lag jitters and softens occasional jump outliers for steadier estimates.',
        baseAnchorLabel: 'Base Scale Model',
        anchorSrcDefault: 'Default',
        anchorSrcUser: 'Custom',
        anchorSrcFallback: 'Fallback',
        anchorPoolQ: 'Base Scale Q: ~{usd}',
        anchorPoolQHelp: 'Base Scale Q is the cycle budget in 1.00× base-model API USD.\nThe headline number reflects your current model mix so toggling factors stays smooth.',
        paramBase: 'Base 1.00×',
        paramFitted: 'Fitted',
        paramDefault: 'Default 1.00×',
        paramCacheName: 'Cache Read Weight',
        paramOutName: 'Output / Thinking Weight',
        interpBase: 'Reference 1.00× price scale for this pool.',
        interpModelEff: 'Burns ~{v}× quota per API $ vs base (more efficient).',
        interpModelHeavy: 'Burns ~{v}× quota per API $ vs base (heavier burn).',
        interpModelNeutral: 'Burns at ~1:1 rate vs base (~{v}×).',
        interpModelUnfit: 'Uses 1.00× API list rate (enable M to fit).',
        interpCacheCheap: 'Cache reads burn ~{v}× their API price (extra savings).',
        interpCacheExpensive: 'Cache reads burn ~{v}× their API price (smaller discount).',
        interpCacheNeutral: 'Cache read burn aligns with API pricing (~{v}×).',
        interpCacheUnfit: 'Follows public API cache discount (enable C to fit).',
        interpOutExpensive: 'Output / thinking burns ~{v}× its API price (costlier).',
        interpOutCheap: 'Output / thinking burns ~{v}× its API price (cheaper).',
        interpOutNeutral: 'Output-to-input burn aligns with API pricing (~{v}×).',
        interpOutUnfit: 'Follows public API output ratio (enable O to fit).',
        trialNotAdopted: 'Not adopted · Trial {val}{clamped} ({reason})',
        trialReasonWorse: 'error ±{trial}pp worse than base ±{base}pp',
        trialReasonMarginal: 'error ±{trial}pp improves too little over base ±{base}pp',
        trialReasonChi2: 'overall fit improvement below adoption bar',
        promoNoteFollow: 'Note: Current segments have not crossed a price transition; promo pass-through is unidentifiable and assumed to follow the API promo price.',
        promoNoteList: 'Note: Current segments have not crossed a price transition; currently assumed to follow standard list price.',
        residualTitle: 'Observed vs Predicted Residuals (pp)',
        residualNoData: 'Not enough segment fits in current cycle.',
        residualSummary: '{l0} ±{mae0}pp → {cur} ±{mae1}pp ({metric})',
        residualBaseOnly: '{base} ±{mae0}pp ({metric})',
        legendObs: 'Observed',
        legendBase: 'Base Pred',
        legendCur: '{lvl} Pred',
        legendHuber: 'Huber downweighted',
        segTipTitle: 'Segment #{idx} · Spend {usd}',
        segTipObs: 'Observed: {v}pp',
        segTipBase: 'Base Pred: {v}pp (err {err}pp)',
        segTipCur: '{lvl} Pred: {v}pp (err {err}pp)',
        segTipMerged: 'Merged {n} raw intervals',
        segTipDownweighted: 'Huber downweighted (lag outlier)',
        rail5hIdle: '5h ready at 100% (starts on next turn)',
        rail5hNewCycle: 'New 5h spent {usd}',
        rail5hBound: '5h bound',
        rail7dBound: '7d bound',
        rail5hEstCap: '/ ~{usd}',
        drillCycleBtn: 'Filter',
        drillCycleTitle: 'Set top global time range to this cycle window',
        couplingLabel: '5h/7d Ratio',
        couplingVal: '5h ≈ {pct}% × 7d',
        couplingUsd: '(~{usd})',
        couplingSrcObs: '{n} paired samples',
        couplingSrcManual: 'Manual',
        couplingSrcInd: 'Independent',
        couplingSrcNone: 'Needs paired samples',
        couplingHelp: 'Over the same interval, 5h and 7d incur identical weighted spend, so 5h/7d pool ratio = Δ7d / Δ5h — independent of API prices or model weights.\nOnce learned, 5h projections automatically reuse calibrated 7d weights.',
        couplingEditBtn: 'Tune',
        couplingInputLabel: '5h / 7d (%)',
        couplingResetAuto: 'Reset auto',
        couplingErrRange: 'Enter a percentage between 1 and 100',
        histFilterAll: 'All',
        showAll5hOlder: 'Show {n} more 5h cycles'
      },
      settings: {
        title: 'Settings',
        closeTitle: 'Close settings',
        langSection: 'Language',
        langDesc: 'Switch UI language immediately (?lang=en overrides without saving)',
        generalSection: 'Refresh & Polling',
        autoRefreshName: 'Auto-Refresh Interval',
        autoRefreshDesc: 'Polls only while pane is visible; pauses automatically in background',
        autoRefreshHelp: 'Controls automatic polling frequency while the side pane is visible.\nWhen hidden or minimized, polling pauses completely for zero idle overhead.',
        modulesSection: 'Modules & Order',
        moveUp: 'Move up',
        moveDown: 'Move down',
        toggleModuleTitle: 'Enable or disable this module',
        sourcesSection: 'Data Sources & Local Index',
        sourcesHelp: 'All conversation databases are opened strictly read-only (mode=ro) and never modified or uploaded.\nEnabled sources are aggregated into the local SQLite index for analytics modules.',
        desktopName: 'Antigravity Desktop',
        desktopDesc: 'Read-only scan of conversations/*.db ({n} DBs)',
        cliName: 'Antigravity CLI',
        cliDesc: 'Read-only scan of antigravity-cli/conversations/*.db ({n} DBs)',
        indexedTurns: 'Indexed turns: {n}',
        lastIndexed: 'Last indexed: {time}',
        rebuildHint: 'Rebuilding clears only the telemetry cache; quota anchors are preserved.',
        rebuilding: 'Rebuilding…',
        rebuildBtn: 'Rebuild Index',
        rebuildDone: 'Rebuild done: {dbs} DBs scanned in {ms}ms',
        rebuildFail: 'Rebuild failed: {msg}',
        pricingSection: 'Pricing Management',
        promoBadge: 'Promo',
        defaultAnchorsNote: 'Default 1.00× Anchors: {list}',
        defaultsPath: 'Offline defaults (pricing_defaults.json)',
        builtinDefaults: 'Built-in defaults',
        overridesPath: 'User overrides (pricing_overrides.json)',
        autoSyncName: 'Auto-Sync Remote Pricing',
        autoSyncDesc: 'Updates reference rates every 24h from LiteLLM / OpenRouter',
        autoSyncHelp: 'When enabled, refreshes public reference API prices every 24h from LiteLLM / OpenRouter JSON.\nWhen disabled, runs 100% offline using built-in defaults and local overrides.',
        lastSynced: 'Last sync: {time}',
        neverSynced: 'Never synced',
        syncing: 'Syncing…',
        syncBtn: 'Sync Pricing Now',
        syncOk: 'Synced successfully ({n} models matched)',
        syncOkFiltered: 'Synced: scanned {total} remote entries, kept {n} relevant models',
        syncErr: 'Sync warning: {msg}',
        syncFail: 'Sync failed: {msg}',
        collapsePricing: 'Hide Model Pricing & Overrides',
        expandPricing: 'Show Model Pricing & Custom Overrides',
        loadingPricing: 'Loading pricing table…',
        restoreDefault: 'Reset',
        saveOverride: 'Save Override',
        restoreFail: 'Reset failed: {msg}',
        saveFail: 'Save override failed: {msg}',
        thThreshold: 'Long-Context Threshold',
        thThresholdPlaceholder: 'Empty = none',
        thInAbove: 'Above-Thresh Input ($/1M)',
        thOutAbove: 'Above-Thresh Output ($/1M)',
        thCacheAbove: 'Above-Thresh Cache Read ($/1M)'
      },
      update: {
        sectionTitle: 'Version & Auto-Update',
        pillLabel: '↑ v{ver}',
        pillTitle: 'Update v{ver} available — click for details',
        popTitle: 'Update Available',
        upToDate: 'Up to date',
        installGit: 'Git Install',
        installTarball: 'Standalone',
        installBuiltin: 'Built-in',
        modeLabel: 'Update Policy',
        modeHelp: 'Auto: Checks GitHub Releases every 6h, downloads & smoke-tests in the background, and applies on click or next restart.\nNotify: Shows update badge only; downloads when you click Update.\nOff: 100% offline, never checks for updates.',
        manualOnlyBadge: 'Optional',
        manualOnlyNote: 'Marked by the maintainer as an optional minor release (auto-push skipped). Click Update anytime to install manually.',
        modeAuto: 'Auto',
        modeNotify: 'Notify',
        modeOff: 'Off',
        checkBtn: 'Check Now',
        checking: 'Checking…',
        applyBtn: 'Update & Restart',
        restartBtn: 'Restart to Apply v{ver}',
        applying: 'Preparing update…',
        rollbackBtn: 'Rollback to v{ver}',
        rollingBack: 'Rolling back…',
        skipBtn: 'Skip Version',
        viewGithub: 'View on GitHub',
        copyCmd: 'Copy Update Cmd',
        stagedReady: 'Verified & smoke-tested — restart now to apply, or it will apply automatically next launch.',
        staging: 'Downloading & verifying update package…',
        hostRestartNote: 'This release updates sidecar.json; restart Antigravity after applying for full effect.',
        restartingBanner: 'Applying v{ver} and restarting AGY Lens…',
        rollingBackBanner: 'Rolling back to v{ver} and restarting…',
        reopenFallback: 'Update ready (v{ver}) — close and reopen the AGY Lens panel to finish reloading.',
        justUpdatedBanner: 'Updated to v{to} (from v{from})',
        mismatchBanner: 'Disk plugin updated to v{disk} — reload panel to sync versions.',
        reloadBtn: 'Reload',
        ackBtn: 'Got it',
        lastChecked: 'Last checked: {time}',
        neverChecked: 'Never checked',
        failedWarn: 'Previous attempt to upgrade to v{ver} failed and was safely rolled back.',
        noNotes: 'No release notes summary available. View full changelog on GitHub.',
        blocked: {
          dirty_git: 'Local Git working tree has uncommitted changes; auto-overwrite skipped to protect your edits.',
          non_main_branch: 'Repository is not on main branch; auto-update skipped.',
          custom_remote: 'Origin remote does not match upstream repo; auto-update skipped.',
          git_unavailable: 'git executable not found in PATH; cannot auto-update Git clone.',
          git_locked: 'Active .git/index.lock detected; retry later.',
          not_writable: 'Plugin directory is not writable.',
          builtin_plugin: 'Built-in plugins are managed by Antigravity.',
          standalone_cli: 'Running in Standalone Web / CLI mode. Update via git pull or npm, then restart the server.',
          git_error: 'Unable to inspect Git repository state.'
        }
      },
      accounts: {
        allAccounts: 'All Accounts',
        filterTitle: 'Filter analytics, sessions & quota by account',
        filterAria: 'Filter by account',
        switchBtn: 'Switch',
        switchTitle: 'Log an account switch timestamp (does not alter current view filter)',
        activeBoth: 'Active: {name}',
        activeSplit: 'CLI: {cli} · IDE: {desktop}',
        defaultTag: 'Default',
        archivedTag: 'Archived',
        unattributed: 'Unattributed',
        unattributedNote: '{n} legacy turns without valid timestamps are marked "Unattributed" (visible only under All Accounts, never mixed into an account).',
        popTitle: 'Log Account Switch',
        currentActive: 'Currently Active',
        targetAccount: 'Switch To Account',
        scopeLabel: 'Applies To',
        scopeAll: 'All (CLI + IDE)',
        scopeCli: 'CLI Only',
        scopeDesktop: 'Desktop Only',
        timeLabel: 'Effective Time',
        timeNow: 'Now',
        timeCustom: 'Custom / Backfill',
        noteLabel: 'Note (optional)',
        notePlaceholder: 'e.g. Primary 5h exhausted, switching to alt',
        previewBtn: 'Preview Impact',
        previewing: 'Checking…',
        previewSummary: 'Reassigns {turns} existing turns across {convs} conversations.',
        previewZero: '0 existing turns affected — applies to upcoming turns from this time onward.',
        saveSwitchBtn: 'Log Switch',
        saving: 'Saving…',
        noSwitchYet: 'No switch logged yet (defaults to Default)',
        activeFrom: 'Since {time}',
        overrideBadge: 'Pinned',
        sessionAccTitle: 'Click to reassign this conversation or start a switch from its first turn',
        reassignLabel: 'Session Account',
        autoByTimeline: 'Auto (by switch timeline)',
        applyOverride: 'Apply',
        startSwitchLabel: 'Start switch from this session ({time} · {src})',
        startSwitchBtn: 'Start Switch Here',
        quotaAllOverview: 'Per-Account Quota Overview',
        quotaAllHint: 'Quotas are strictly isolated per account and never blended. Click any account card to open full calibration & anchor history, or log a snapshot below.',
        quotaNoAnchors: 'No quota snapshots yet',
        quotaDrillDown: 'Open calibration →',
        bestBothPill: 'Best headroom',
        bestGeminiPill: 'Best Gemini',
        best3pPill: 'Best 3P',
        switchHintEmail: 'CLI login ({email}) matches "{suggested}", while timeline is still on "{current}". Log a switch?',
        switchHintReset: '/usage {pool} reset time matches "{suggested}" instead of "{current}" — skipped writing to avoid mix-up. Forgot to switch?',
        switchHintApply: 'Log switch to {acc}',
        switchHintDismiss: 'Dismiss',
        syncSkippedMismatch: 'Looks like CLI switched to "{acc}" — skipped saving to prevent mix-up. Review the hint above.',
        quotaFormAccount: 'Account',
        quotaNearSwitchWarn: 'Heads-up: this snapshot is within {min} min of a switch ({acc} · {time}). Please confirm it belongs to "{logged}".',
        collapseBtn: 'Hide',
        sectionTitle: 'Accounts & Switch Timeline',
        sectionHelp: '100% local manual tagging — never reads OAuth tokens or host logs. Isolates CLI / Desktop usage and quota cycles by switch timestamps; preserved across index rebuilds.',
        singleHint: 'Running in single-account stealth mode with zero header clutter. Add a 2nd account to unlock account filtering, quick switch, and isolated quota calibration.',
        addTitle: 'Add Account',
        nameLabel: 'Account Name',
        namePlaceholder: 'e.g. Ultra Alt / Work',
        colorLabel: 'Color',
        noteOptional: 'Note (optional)',
        noteFieldPlaceholder: 'e.g. Personal Ultra plan',
        renameDefaultLabel: 'Also rename existing Default account to (optional, avoids ghost "Default")',
        renameDefaultPlaceholder: 'e.g. Ultra Primary',
        addToggleBtn: '+ Add Account',
        manageAccounts: 'Manage Accounts & Timeline…',
        addBtn: 'Add Account',
        adding: 'Adding…',
        archiveBtn: 'Archive',
        restoreBtn: 'Restore',
        mergeBtn: 'Merge',
        mergeTitle: 'Merge "{name}"',
        mergeTarget: 'Merge Into',
        mergeAnchorLabel: 'Quota Anchors',
        mergeAnchorReassign: 'Reassign all to target',
        mergeAnchorDelete: 'Delete source anchors',
        mergeWarn: 'All switch records and session overrides will be rewritten to the target account so historical spans never drift. This cannot be undone.',
        mergeConfirmBtn: 'Confirm Merge',
        switchesTitle: 'Switch Timeline ({n})',
        switchesEmpty: 'No switches recorded yet. Click "Log / Backfill Switch" to start attributing usage by time.',
        backfillBtn: 'Log / Backfill Switch',
        deleteSwitch: 'Delete',
        errNameRequired: 'Account name is required',
        errInvalidTime: 'Please select a valid effective time',
        savedMsg: 'Saved'
      },
      autoQuota: {
        sectionTitle: 'Auto Quota Alignment',
        enableLabel: 'Enable auto alignment',
        disclosureTitle: 'How it works & risk notice',
        disclosure: 'When enabled, AGY Lens invokes the official local agy CLI (agy -p "/usage" --output-format json) only after both the cooldown and activity thresholds are met (0 model tokens, 0 new conversations, never reads OAuth credentials or internal RPCs). Equivalent to running /usage manually, though no automation can guarantee 100% zero risk.',
        providerLabel: 'Sync Method',
        providerAgyCli: 'Official agy CLI (/usage JSON)',
        intervalLabel: 'Min Interval',
        minTurnsLabel: 'New Turns ≥',
        minSpendLabel: 'New Spend ≥ ($)',
        gateHelp: 'Requires ALL 3 conditions (cooldown + new turns + new spend) before background sync triggers; zero calls while idle.',
        include5hLabel: 'Also record 5h window',
        include5hDesc: 'Enabled by default: captures 5h snapshots alongside 7d (0 extra calls) for dual-window projection',
        accountBindLabel: 'CLI Account',
        accountBindTimeline: 'Follow CLI switch timeline',
        cliPathLabel: 'Custom agy path (optional)',
        cliPathPlaceholder: 'Blank for auto-detect, or absolute path',
        cliReady: 'CLI Ready',
        cliMissing: 'agy CLI not detected',
        cliAuthErr: 'agy CLI is not signed in — run `agy` once in a terminal to log in',
        cliNetErr: 'Network or proxy connection failed',
        cliTimeoutErr: 'agy /usage command timed out',
        cliParseErr: 'Could not parse agy /usage output',
        installTitle: 'Install & sign in to official agy CLI',
        installStep1: '1. Run this command in {shell} (copy only — never auto-executed):',
        installStep2: '2. Run `agy` once in your terminal to sign in, then click Re-check.',
        copyCmdBtn: 'Copy',
        docsLink: 'Install docs ↗',
        recheckBtn: 'Re-check',
        rechecking: 'Checking…',
        syncNowBtn: 'Sync Now',
        syncingBtn: 'Syncing…',
        lastSyncedAt: 'Last synced: {time}',
        neverSynced: 'Never synced',
        progressLine: 'Progress: {turns}/{minTurns} turns · {spend}/{minSpend}',
        cooldownWait: 'Cooldown {dur}',
        gateReady: 'Thresholds met — will sync on next refresh',
        gateNearSwitch: 'Near account switch (<5m) — paused',
        syncOkInserted: 'Recorded {n} precision snapshot(s)',
        syncOkUnchanged: 'No quota change — skipped duplicate',
        syncOkInsertedAcc: 'Recorded {n} precision snapshot(s) ({acc})',
        syncOkUnchangedAcc: 'No quota change — skipped duplicate ({acc})',
        syncNowTargetTip: 'Sync to bound CLI account: {acc}',
        targetAccPrefix: 'Target: {acc}',
        badgeAuto: 'Auto',
        badgeAutoTitle: 'Auto-synced via official agy CLI',
        quotaBarOff: 'Auto sync: Off',
        quotaBarGoSettings: 'Settings',
        quotaBarOn: 'Auto {h}h',
        quotaBarWarn: 'CLI not ready',
        quotaBarTip: 'Interval ≥{h}h · {turns}/{minTurns} turns · {spend}/{minSpend} · Last: {last}',
        quotaBarTipAcc: 'Target: {acc} · Interval ≥{h}h · {turns}/{minTurns} turns · {spend}/{minSpend} · Last: {last}'
      }
    }
  };

  function getLang() {
    if (state.query.lang) return state.query.lang;
    const cfgLang = normalizeLang(state.config.lang);
    return cfgLang || 'zh-CN';
  }

  function t(path, vars) {
    const lang = getLang();
    const parts = path.split('.');
    let cur = I18N[lang];
    for (const p of parts) {
      if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
      else {
        cur = null;
        break;
      }
    }
    if (cur == null && lang !== 'zh-CN') {
      cur = I18N['zh-CN'];
      for (const p of parts) {
        if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
        else {
          cur = path;
          break;
        }
      }
    }
    if (typeof cur === 'function') return cur(vars);
    let str = String(cur ?? path);
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        str = str.replaceAll(`{${k}}`, String(v ?? ''));
      }
    }
    return str;
  }

  // =========================================================================
  // 5. Formatting, Escaping & Defensive Utilities
  // =========================================================================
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

  function reconcileSelectedAccount() {
    const st = state.accountsState;
    if (!st || !st.multiAccountActive) {
      state.accountId = 'all';
      return;
    }
    if (!state.userChangedAccount && state.config?.defaultAccountId) {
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

  function baseName(p) {
    if (!p) return t('common.unknownWorkspace');
    const clean = String(p).replace(/^file:\/\//, '').replace(/\/+$/, '');
    const parts = clean.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : clean;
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

  // =========================================================================
  // 6. Default Config & Application State
  // =========================================================================
  const OBS_MATRIX_METRIC_IDS = ['weightedHit', 'keepRate', 'avgCost', 'totalCost', 'missPenalty', 'turns'];
  const DEFAULT_OBS_GAP_BREAKPOINTS = [60, 300, 600, 3600];
  const OBS_GAP_PRESETS = [2, 5, 10, 20, 60, 300, 600, 900, 1800, 3600, 7200, 21600];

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
    autoQuota: {
      enabled: false,
      provider: 'agy_cli',
      intervalMinutes: 120,
      minTurns: 20,
      minSpendUsd: 3.0,
      include5h: true,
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
      lastFetchedAt: 0,
      loading: false,
      probing: false,
      syncing: false,
      disclosureOpen: true,
      msg: '',
      msgTone: '',
      copyStatus: ''
    },

    configLoaded: false,
    userChangedRange: false,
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
      switchesOpen: false,
      addName: '',
      addColor: '#4eb88e',
      addNote: '',
      renameDefaultTo: '',
      adding: false,
      editingId: null,
      editName: '',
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
    modelView: 'models', // 'models' | 'workspaces'
    calMetric: 'cost', // 'cost' | 'tokens' | 'turns'
    widePane: window.matchMedia('(min-width: 680px)').matches,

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
    quotaCurrentOpen: false,
    quotaLabOpenByKey: new Map(),
    quotaOlderOpen: false,
    quotaAnchorWinFilter: 'all', // 'all' | '7d' | '5h'
    quotaShowAll5hOlder: false,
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
    quotaOverviewByAccount: null,
    quotaError: null,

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

    rebuilding: false,
    rebuildMsg: '',

    settingsOpen: false,
    refreshing: false,
    lastUpdatedAt: 0,
    globalError: '',
    refreshTimer: null,
    freshnessTimer: null,
    pinnedHelpEl: null
  };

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
    refreshSelectWrap: $('refresh-select-wrap'),
    btnRefresh: $('btn-refresh'),
    btnSettings: $('btn-settings'),
    accountBar: $('account-bar'),
    btnAccountFilter: $('btn-account-filter'),
    accountFilterDot: $('account-filter-dot'),
    accountFilterLabel: $('account-filter-label'),
    accountActiveSummary: $('account-active-summary'),
    btnAccountSwitch: $('btn-account-switch'),
    rangeBar: $('range-bar'),
    rangePills: $('range-pills'),
    customRangeRow: $('custom-range-row'),
    customFrom: $('custom-from'),
    customTo: $('custom-to'),
    btnApplyCustom: $('btn-apply-custom'),
    sourcesBadge: $('sources-badge'),
    updateBanner: $('update-banner'),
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
    updatePopover: $('update-popover'),
    accountSwitchPopover: $('account-switch-popover'),
    accountFilterMenu: $('account-filter-menu')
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

  function normalizeConfigPayload(res) {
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
    if (dom.readonlyPill) {
      dom.readonlyPill.classList.toggle('hidden', !state.runtime.readOnly);
    }
    if (dom.btnThemeToggle) {
      dom.btnThemeToggle.classList.toggle('hidden', !isStandaloneMode() || typeof window.__AGY_LENS_SET_THEME__ !== 'function');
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

  async function refreshQuotaOnly() {
    try {
      const accQs = `?account=${encodeURIComponent(state.accountId || 'all')}`;
      const qRes = await getJson(`/api/quota/anchors${accQs}`);
      state.quotaData = qRes;
      if (Array.isArray(qRes?.byAccount)) state.quotaOverviewByAccount = qRes.byAccount;
      state.quotaError = null;
    } catch (err) {
      state.quotaError = err.message;
    }
    renderGrid();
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

  async function refreshAll(manual = false) {
    if (state.refreshing) {
      if (manual) state.pendingManualRefresh = true;
      return;
    }
    if (!manual && document.visibilityState !== 'visible') return;

    state.refreshing = true;
    state.globalError = '';
    updateFreshnessUI();
    dom.btnRefresh.classList.add('spinning');

    try {
      // Self-heal config if initial boot /api/config hit a transient sidecar restart window.
      if (!state.configLoaded) {
        try {
          const cfgRes = await getJson('/api/config');
          normalizeConfigPayload(cfgRes);
          state.configLoaded = true;
          if (!state.userChangedRange) {
            state.rangeKey = state.config.defaultRange || '7d';
          }
        } catch {
          // keep current fallback; will retry on next refresh
        }
      }

      // Refresh accounts state first when not yet loaded so subsequent requests use valid accountId.
      let fetchedAccounts = false;
      if (!state.accountsState) {
        try {
          state.accountsState = await getJson('/api/accounts');
          reconcileSelectedAccount();
          fetchedAccounts = true;
        } catch {
          // keep fallback
        }
      }

      const accParam = encodeURIComponent(state.accountId || 'all');
      const sessionMods = getNeededSessionModules();
      const analyticsMods = getNeededAnalyticsModules();
      const needQuota = isModuleActiveForView('quota-budget');
      const tasks = [];

      if (!fetchedAccounts) {
        tasks.push(
          getJson('/api/accounts')
            .then((d) => {
              state.accountsState = d;
              reconcileSelectedAccount();
            })
            .catch(() => {})
        );
      }

      if (sessionMods.length > 0) {
        const cid = encodeURIComponent(resolveConversationId());
        const mods = encodeURIComponent(sessionMods.join(','));
        tasks.push(
          getJson(`/api/session?conversationId=${cid}&modules=${mods}`)
            .then((d) => {
              state.session = d;
              state.sessionError = null;
            })
            .catch((e) => {
              state.sessionError = e.message;
            })
        );
        if (isStandaloneMode()) {
          const srcs = encodeURIComponent(getActiveSourcesList().join(','));
          tasks.push(
            getJson(`/api/sessions/recent?limit=15&sources=${srcs}&account=${accParam}`)
              .then((d) => {
                if (Array.isArray(d?.sessions)) state.recentSessions = d.sessions;
              })
              .catch(() => {})
          );
        }
      }

      if (analyticsMods.length > 0) {
        const srcs = encodeURIComponent(getActiveSourcesList().join(','));
        const mods = encodeURIComponent(analyticsMods.join(','));
        let qs = `range=${encodeURIComponent(state.rangeKey)}&sources=${srcs}&modules=${mods}&account=${accParam}`;
        if (state.rangeKey === 'custom' && state.customFrom && state.customTo) {
          qs += `&from=${encodeURIComponent(state.customFrom)}&to=${encodeURIComponent(state.customTo)}`;
        }
        tasks.push(
          getJson(`/api/analytics?${qs}`)
            .then((d) => {
              state.analytics = d;
              state.analyticsError = null;
            })
            .catch((e) => {
              state.analyticsError = e.message;
            })
        );
      }

      if (needQuota) {
        tasks.push(
          getJson(`/api/quota/anchors?account=${accParam}`)
            .then((d) => {
              state.quotaData = d;
              if (Array.isArray(d?.byAccount)) state.quotaOverviewByAccount = d.byAccount;
              state.quotaError = null;
            })
            .catch((e) => {
              state.quotaError = e.message;
            })
        );
      }

      if (
        state.config.autoQuota?.enabled &&
        (needQuota || state.settingsOpen) &&
        (manual || Date.now() - state.autoQuota.lastFetchedAt > 60000)
      ) {
        tasks.push(
          getJson('/api/auto-quota/status')
            .then((d) => {
              state.autoQuota.data = d;
              state.autoQuota.lastFetchedAt = Date.now();
            })
            .catch(() => {})
        );
      }

      if (isModuleActiveForView('model-cost') && !state.pricing.data && !state.pricing.prefetching) {
        state.pricing.prefetching = true;
        tasks.push(
          getJson('/api/pricing')
            .then((d) => {
              if (!state.pricing.data) state.pricing.data = d;
            })
            .catch(() => {})
            .finally(() => {
              state.pricing.prefetching = false;
            })
        );
      }

      if (manual || Date.now() - state.update.lastFetchedAt > 60000) {
        tasks.push(
          getJson('/api/update/status')
            .then((d) => {
              state.update.data = d;
              state.update.lastFetchedAt = Date.now();
            })
            .catch(() => {})
        );
      }

      if (
        isModuleActiveForView('request-speed') &&
        isCardExpandedForView('request-speed') &&
        state.reqSpeed.tab === 'requests'
      ) {
        tasks.push(fetchRequestsPage({ silent: true }));
      }

      await Promise.all(tasks);
      state.lastUpdatedAt = Date.now();
    } catch (err) {
      state.globalError = err.message || t('header.refreshFailed');
    } finally {
      state.refreshing = false;
      dom.btnRefresh.classList.remove('spinning');
      renderAll(!manual);
      if (state.pendingManualRefresh) {
        state.pendingManualRefresh = false;
        refreshAll(true);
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

    const sec = num(state.config.refreshSec, 30);
    if (document.visibilityState === 'visible') {
      if (sec > 0) {
        state.refreshTimer = setInterval(() => {
          if (document.visibilityState === 'visible') refreshAll(false);
        }, sec * 1000);
      }
      state.freshnessTimer = setInterval(updateFreshnessUI, 1000);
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

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      resetRefreshTimer();
      refreshAll(false);
    } else {
      resetRefreshTimer();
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
    if (dom.obsCellPopover) {
      dom.obsCellPopover.setAttribute('aria-label', t('header.matrixPopoverAria'));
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

  function dropdownScopeOf(id) {
    if (!id) return '';
    if (id.startsWith('hdr-')) return 'header';
    if (id.startsWith('set-') || id.startsWith('acc-merge-')) return 'settings';
    return 'grid';
  }

  function rerenderDropdownScope(scope) {
    if (scope === 'header') renderHeader();
    else if (scope === 'settings') renderSettings();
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
               return `<button type="button" class="req-dd-item ${sel ? 'active' : ''}" role="option" aria-selected="${sel}" data-action="${esc(pickAction)}" data-value="${esc(it.value)}"${extraAttrs}>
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
    dom.stickyHeader.classList.toggle('hidden', Boolean(state.query.hideHeader));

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

    if (state.globalError) {
      dom.globalBanner.textContent = state.globalError;
      dom.globalBanner.classList.remove('hidden');
    } else {
      dom.globalBanner.classList.add('hidden');
    }

    renderAccountBar();
    renderUpdateUI();
  }

  function renderAccountBar() {
    if (!dom.accountBar) return;
    const multi = isMultiAccountActive();
    dom.accountBar.classList.toggle('hidden', !multi);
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
      dom.accountActiveSummary.textContent =
        cliId === deskId
          ? t('accounts.activeBoth', { name: cliName })
          : t('accounts.activeSplit', { cli: cliName, desktop: deskName });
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
            ${tags.map((tg) => `<span class="pill outline" style="font-size:9px;height:15px;padding:0 4px">${esc(tg)}</span>`).join('')}
            ${isArchived ? `<span class="pill warn" style="font-size:9px;height:15px;padding:0 4px">${esc(t('accounts.archivedTag'))}</span>` : ''}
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
    const recInfo = computeRecommendedAccounts(state.quotaOverviewByAccount || state.quotaData?.byAccount);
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
      <form id="acc-switch-form" style="display:flex;flex-direction:column;gap:7px">
        <div class="field">
          <label>${esc(t('accounts.targetAccount'))}</label>
          <div class="acc-target-picker" role="radiogroup" aria-label="${esc(t('accounts.targetAccount'))}">
            ${activeAccounts
              .map((a) => {
                const selected = f.accountId === a.id;
                const isRec = a.id === recInfo.bestGeminiId || a.id === recInfo.best3pId;
                const gPct = recInfo.geminiRemByAcc.get(a.id);
                const hrHtml =
                  gPct != null
                    ? `<span class="acc-target-headroom">G ${Math.round(gPct)}%</span>`
                    : '';
                const checkSvg = selected
                  ? '<svg class="icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>'
                  : '';
                return `<button type="button" class="acc-target-chip ${selected ? 'active' : ''} ${isRec ? 'recommended' : ''}" role="radio" aria-checked="${selected}" data-action="set-acc-sw-target" data-account-id="${esc(a.id)}">
                  <span class="acc-dot" style="background:${safeColor(a.color)}"></span>
                  <span class="truncate">${esc(a.name)}</span>
                  ${hrHtml}
                  ${checkSvg}
                </button>`;
              })
              .join('')}
          </div>
        </div>
        <div class="field">
          <label>${esc(t('accounts.scopeLabel'))}</label>
          <div class="seg" style="width:100%">
            <button type="button" style="flex:1" class="${f.source === 'all' ? 'active' : ''}" data-action="set-acc-sw-scope" data-scope="all">${esc(t('accounts.scopeAll'))}</button>
            <button type="button" style="flex:1" class="${f.source === 'cli' ? 'active' : ''}" data-action="set-acc-sw-scope" data-scope="cli">${esc(t('accounts.scopeCli'))}</button>
            <button type="button" style="flex:1" class="${f.source === 'desktop' ? 'active' : ''}" data-action="set-acc-sw-scope" data-scope="desktop">${esc(t('accounts.scopeDesktop'))}</button>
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
      if (state.settingsOpen) renderSettings();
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
      if (state.settingsOpen) renderSettings();
    }
  }

  async function pollForRestartCompletion(prevVersion, targetVersion) {
    const deadline = Date.now() + 12000;
    let sawDown = false;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 800));
      try {
        const res = await apiFetch('/api/health', { cache: 'no-store' });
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
  // 10. Rendering: Module 1 — Live Context
  // =========================================================================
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

    const badges = `
      <span class="pill accent truncate" title="${esc(lc.modelId || lc.displayName)}">${esc(lc.displayName || lc.modelId || t('common.unknownModel'))}</span>
      ${lc.pool ? `<span class="pill outline">${esc(poolLabel(lc.pool))}</span>` : ''}
    `;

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
      <div class="session-meta-row">
        <span class="pill outline">${esc(sourceLabel(s.source))}</span>
        ${sessionAccPillHtml}
        <span class="truncate" title="${esc(s.title || s.workspace || s.conversationId)}">${esc(titleText)}</span>
      </div>
      ${sessionAccEditorHtml}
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
    const lastHitRatio = num(last.hitRatio, 0);
    const sessHitRatio = num(sess.hitRatio, 0);

    const statusBadge = isCold
      ? `<span class="pill warn">${esc(t('cache.coldBadge'))}</span>`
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

    const W = 480;
    const H = 132;
    const padL = 52;
    const padR = 10;
    const padT = 10;
    const padB = 20;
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
        ${showAvgLbl ? `<text class="obs-axis-label obs-axis-avg mono" x="${padL - 5}" y="${(yAvg + 3).toFixed(1)}" text-anchor="end">avg ${esc(fmtTokens(avgTot))}</text>` : ''}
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
        const tag = tItem.cold ? t('cache.tipCold') : tItem.drop ? t('cache.tipDrop') : '';
        const tip = `Step #${tItem.stepIdx ?? i + 1}${tag}\n${t('cache.tipHit')}: ${fmtPct(tItem.hitRatio, 1)}\nCache Read: ${fmtTokens(cr)}\nUncached In: ${fmtTokens(ui)}`;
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
                    ${uiH > 0 ? `<rect x="${x.toFixed(1)}" y="${yUi.toFixed(1)}" width="${barW.toFixed(1)}" height="${uiH.toFixed(1)}" fill="${tItem.drop ? 'var(--bad)' : tItem.cold ? 'var(--warn)' : 'var(--ch-uncached)'}"/>` : ''}
                   </g>`
                : ''
            }
            ${(tItem.cold || tItem.drop) && tot > 0 ? `<circle cx="${cx.toFixed(1)}" cy="${Math.max(padT + 2.5, yUi - 4).toFixed(1)}" r="2" fill="${tItem.drop ? 'var(--bad)' : 'var(--warn)'}"/>` : ''}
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
            <span class="legend-item"><span class="legend-swatch" style="background:var(--warn)"></span>${esc(t('cache.legendCold'))}</span>
            <span class="legend-item"><span class="legend-swatch" style="background:var(--bad)"></span>${esc(t('cache.legendDrop'))}</span>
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
  function renderModelCost(expanded) {
    if (state.analyticsError) {
      return {
        badges: `<span class="pill bad">${esc(t('common.readFailed'))}</span>`,
        body: `<div class="banner error">${esc(state.analyticsError)}</div>`
      };
    }

    const mc = state.analytics?.modelCost;
    if (!mc) {
      return {
        badges: `<span class="pill outline">${esc(t('cost.badge'))}</span>`,
        body: `<div class="muted-note">${esc(t('cost.noData'))}</div>`
      };
    }

    const models = Array.isArray(mc.models) ? [...mc.models] : [];
    const workspaces = Array.isArray(mc.workspaces) ? [...mc.workspaces] : [];
    const topSessions = Array.isArray(mc.topSessions) ? [...mc.topSessions] : [];
    const totalUsd = num(mc.totalCostUsd, 0);
    const savedUsd = num(mc.cacheSavedUsd, 0);

    const top3 = [...models]
      .sort((a, b) => num(b.costUsd, 0) - num(a.costUsd, 0))
      .slice(0, 3);

    let html = `
      <div class="cost-headline-row">
        <span class="cost-big num mono">${fmtUsd(totalUsd)}</span>
        <div class="legend-inline">
          <span class="pill ok num">${esc(t('cost.savedPill', { usd: fmtUsd(savedUsd) }))}</span>
          ${num(mc.longContextTurns, 0) > 0 ? `<span class="pill warn num">${esc(t('cost.longCtxPill', { n: mc.longContextTurns }))}</span>` : ''}
          ${num(mc.unpricedTurns, 0) > 0 ? `<span class="pill outline num">${esc(t('cost.unpricedPill', { n: mc.unpricedTurns }))}</span>` : ''}
        </div>
      </div>
      ${
        top3.length
          ? `<div class="top-models-pills">${top3.map((m) => {
              const share = num(m.share, totalUsd > 0 ? num(m.costUsd, 0) / totalUsd : 0);
              return `<span class="pill num" title="${esc(m.canonicalId)}">${esc(m.displayName || m.canonicalId)} · ${(share * 100).toFixed(0)}%</span>`;
            }).join('')}</div>`
          : `<div class="muted-note">${esc(t('cost.emptyRange'))}</div>`
      }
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
        if (sortKey === 'turns') return num(b.turns, 0) - num(a.turns, 0);
        if (sortKey === 'tokens') return num(b.totalTokens, 0) - num(a.totalTokens, 0);
        if (sortKey === 'cache') return num(b.cacheHitRatio, 0) - num(a.cacheHitRatio, 0);
        return num(b.costUsd, 0) - num(a.costUsd, 0);
      });

      workspaces.sort((a, b) => num(b.costUsd, 0) - num(a.costUsd, 0));

      const showSort = state.modelView === 'models' || state.modelView === 'sessions';
      html += `
        <div class="card-expanded">
          <div class="toolbar-inline">
            <div class="seg">
              <button type="button" class="${state.modelView === 'models' ? 'active' : ''}" data-action="set-model-view" data-view="models">${esc(t('cost.byModel', { n: models.length }))}</button>
              <button type="button" class="${state.modelView === 'sessions' ? 'active' : ''}" data-action="set-model-view" data-view="sessions">${esc(t('cost.bySession', { n: topSessions.length }))}</button>
              <button type="button" class="${state.modelView === 'workspaces' ? 'active' : ''}" data-action="set-model-view" data-view="workspaces">${esc(t('cost.byWorkspace', { n: workspaces.length }))}</button>
            </div>
            ${
              showSort
                ? `<div class="sort-pills">
                    <button type="button" class="sort-btn ${sortKey === 'cost' ? 'active' : ''}" data-action="set-model-sort" data-sort="cost">${esc(t('cost.sortCost'))}</button>
                    <button type="button" class="sort-btn ${sortKey === 'tokens' ? 'active' : ''}" data-action="set-model-sort" data-sort="tokens">${esc(t('cost.sortTokens'))}</button>
                    <button type="button" class="sort-btn ${sortKey === 'turns' ? 'active' : ''}" data-action="set-model-sort" data-sort="turns">${esc(t('cost.sortTurns'))}</button>
                    <button type="button" class="sort-btn ${sortKey === 'cache' ? 'active' : ''}" data-action="set-model-sort" data-sort="cache">${esc(t('cost.sortCache'))}</button>
                   </div>`
                : ''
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
                      return `
                        <div class="model-item">
                          <div class="model-item-top">
                            <div class="model-item-name">
                              <span class="truncate" title="${esc(m.canonicalId)}">${esc(m.displayName || m.canonicalId)}</span>
                              ${m.longContextTurns > 0 ? '<span class="pill warn">&gt;200k</span>' : ''}
                              ${promoLabel ? `<span class="pill warn promo-pill" data-tip="${esc(formatPromoLabel(promoLabel))}">${esc(t('settings.promoBadge'))}</span>` : ''}
                            </div>
                            <span class="model-item-cost num mono">${isUnpriced ? `<span class="pill warn">${esc(t('pricingSrc.unpriced'))}</span>` : fmtUsd(m.costUsd)}</span>
                          </div>
                          <div class="model-item-sub num">
                            <span>${esc(t('cost.modelSub', { turns: num(m.turns), tok: fmtTokens(totTok), cache: fmtPct(m.cacheHitRatio, 0) }))}</span>
                            <span class="pill outline">${esc(pricingSourceLabel(m.pricingSource))}</span>
                          </div>
                        </div>
                      `;
                    }).join('');
                  })()
                : state.modelView === 'sessions'
                  ? topSessions.map((ss) => {
                      const label = ss.title || (ss.workspace ? baseName(ss.workspace) : '') || String(ss.conversationId || '').slice(0, 8);
                      const srcTag = ss.source === 'desktop' ? 'IDE' : 'CLI';
                      const modelTag = ss.primaryModel ? shortModelName(ss.primaryModel) : '';
                      return `
                        <button type="button" class="model-item session-clickable" data-action="inspect-session" data-conv-id="${esc(ss.conversationId)}">
                          <div class="model-item-top">
                            <div class="model-item-name">
                              <span class="pill outline" style="font-size:9px;flex:none">${srcTag}</span>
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
                  : workspaces.map((w) => `
                    <div class="model-item">
                      <div class="model-item-top">
                        <div class="model-item-name"><span class="truncate" title="${esc(w.workspace)}">${esc(baseName(w.workspace))}</span></div>
                        <span class="model-item-cost num mono">${fmtUsd(w.costUsd)}</span>
                      </div>
                      <div class="model-item-sub num">
                        <span>${esc(t('cost.wsSub', { turns: num(w.turns), tok: fmtTokens(w.totalTokens) }))}</span>
                        <span class="truncate muted-note" style="max-width:160px">${esc(w.workspace || '')}</span>
                      </div>
                    </div>
                  `).join('')
            }
          </div>
        </div>
      `;
    }

    return {
      badges: `<span class="pill outline">${esc(t('cost.badge'))}</span>`,
      body: html
    };
  }

  // =========================================================================
  // 14. Rendering: Module 5 — Calendar Trends & Day Drill-down (1:1 .hm-svg)
  // =========================================================================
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

    const streak = num(ct.streakDays, 0);
    const todayCost = num(ct.todayCostUsd, 0);
    const avg7d = num(ct.avg7dCostUsd, 0);
    const delta = ct.deltaVs7dPct;

    const deltaHtml =
      delta == null || !Number.isFinite(Number(delta))
        ? `<span class="muted-note">${esc(t('cal.no7dBase'))}</span>`
        : `<span class="pill num ${Number(delta) > 15 ? 'warn' : Number(delta) < 0 ? 'ok' : 'outline'}">${esc(t('cal.vs7d', { delta: `${Number(delta) >= 0 ? '+' : ''}${Number(delta).toFixed(1)}%` }))}</span>`;

    const daysArr = Array.isArray(ct.days) ? ct.days : [];
    const dayMap = new Map(daysArr.map((d) => [d.date, d]));
    const sparkDays = [];
    const now = new Date();
    for (let i = 13; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = fmtLocalDateStr(d);
      sparkDays.push(dayMap.get(key) || { date: key, costUsd: 0, tokens: 0, turns: 0 });
    }
    const maxSpark = Math.max(0.001, ...sparkDays.map((d) => num(d.costUsd, 0)));
    const sparkSvg = `
      <svg class="cal-spark svg-chart" viewBox="0 0 132 30" aria-label="${esc(t('cal.sparkAria'))}">
        ${sparkDays
          .map((d, idx) => {
            const val = num(d.costUsd, 0);
            const h = val > 0 ? Math.max(2.5, (val / maxSpark) * 26) : 1.5;
            const x = idx * 9.5 + 1;
            const y = 28 - h;
            const fill = val > 0 ? 'var(--ch-cache)' : 'var(--hm-0)';
            const tip = `${d.date}: ${fmtUsd(val)} (${num(d.turns)} ${t('common.turns')})`;
            return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="6.5" height="${h.toFixed(1)}" rx="1.5" fill="${fill}" data-tip="${esc(tip)}"/>`;
          })
          .join('')}
      </svg>
    `;

    let html = `
      <div class="cal-compact-row">
        <div class="cal-stats">
          <div class="num mono" style="font-size:15px;font-weight:600">${esc(t('cal.todayPrefix'))} ${fmtUsd(todayCost)} <span class="muted-note" style="font-size:11px;font-weight:400">${esc(t('cal.avg7dPrefix'))} ${fmtUsd(avg7d)}</span></div>
          <div>${deltaHtml}</div>
        </div>
        ${sparkSvg}
      </div>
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
    const metric = state.calMetric;
    const totalDays = state.widePane ? 168 : 112;
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const todayDow = (today.getDay() + 6) % 7;
    const numCols = Math.ceil((totalDays + (6 - todayDow)) / 7);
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

    // 1:1 fixed-pixel crisp heatmap (11px cells, 3px gap, 10px labels)
    const cellSz = 11;
    const gap = 3;
    const leftPad = getLang() === 'en' ? 24 : 18;
    const topPad = 16;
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
        if (x - lastMonthX >= 28) {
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
                ? `<div class="day-conv-list">${convs
                    .map(
                      (c) => `
                  <div class="day-conv-row">
                    <div style="min-width:0;flex:1">
                      <div class="truncate" style="font-weight:500" title="${esc(c.title || c.conversationId)}">${esc(c.title || c.conversationId?.slice(0, 8) || t('cal.unnamedSession'))}</div>
                      <div class="muted-note truncate">${esc(sourceLabel(c.source))} · ${esc(baseName(c.workspace))} · ${num(c.turns)} ${esc(t('common.turns'))}</div>
                    </div>
                    <span class="num mono" style="font-weight:600;flex:none">${fmtUsd(c.costUsd)}</span>
                  </div>`
                    )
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
          <div class="seg">
            <button type="button" class="${metric === 'cost' ? 'active' : ''}" data-action="set-cal-metric" data-metric="cost">${esc(t('cal.metricCost'))}</button>
            <button type="button" class="${metric === 'tokens' ? 'active' : ''}" data-action="set-cal-metric" data-metric="tokens">${esc(t('cal.metricTokens'))}</button>
            <button type="button" class="${metric === 'turns' ? 'active' : ''}" data-action="set-cal-metric" data-metric="turns">${esc(t('cal.metricTurns'))}</button>
          </div>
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
        <div class="muted-note" style="font-size:11px">${esc(t('cal.drillHint'))}</div>
        ${drillHtml}
      </div>
    `;
  }

  // =========================================================================
  // 15. Rendering: Module 6 — Global Cache Observatory
  // =========================================================================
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

    const badge = misses > 0
      ? `<span class="pill bad num">${esc(t('obs.badgeMiss', { n: misses }))}</span>`
      : `<span class="pill ok num">${esc(t('obs.badgeOk', { pct: fmtPct(sum.weightedFollowUpHitRatio, 0) }))}</span>`;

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

    return { badges: badge, body: html };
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
      const pts = filteredPts.filter((pt) => pointInObsSlice(pt.completedAt, sl, gran));
      if (pts.length === 0) continue;
      slices.push({
        slice: sl,
        stats: getObsSliceStats(sl, activeFilter),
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

    const W = 480;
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
                        <span class="pill outline" style="font-size:9px;flex:none">${srcTag}</span>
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
      const W = 480;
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
      const minLabelPx = gran === '5h' || gran === '7d' ? 68 : 46;
      const labelStep = Math.max(1, Math.ceil((nSlices * minLabelPx) / plotW));
      const lastCx = pts[nSlices - 1]?.cx ?? 0;
      const dotsAndCols = pts
        .map((p) => {
          const isSel = p.item.slice.key === selectedKey;
          const lowN = p.turns < 10;
          const fullLbl = fmtObsSliceLabel(p.item.slice, gran, false);
          const shortLbl = fmtObsSliceLabel(p.item.slice, gran, true);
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
          const isLast = p.idx === nSlices - 1;
          const isFirst = p.idx === 0;
          const tooCloseToLast = !isLast && nSlices > 1 && lastCx - p.cx < minLabelPx * 0.78;
          const showLabel = isLast || (isFirst && !tooCloseToLast) || (!tooCloseToLast && p.idx % labelStep === 0);
          const xAnchor = isLast && nSlices > 1 ? 'end' : isFirst && nSlices > 1 ? 'start' : 'middle';
          const xPos = isLast && nSlices > 1 ? Math.min(W - 4, p.cx + barW / 2) : isFirst && nSlices > 1 ? Math.max(padL, p.cx - barW / 2) : p.cx;
          const xLbl = showLabel
            ? `<text class="obs-axis-label mono" x="${xPos.toFixed(1)}" y="${H - 5}" text-anchor="${xAnchor}">${esc(shortLbl)}</text>`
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
    const W = 480;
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

    const cmpLabelStep = nB > 7 ? Math.max(1, Math.ceil((nB * 48) / plotW)) : 1;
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
          const isLast = idx === nB - 1;
          const isFirst = idx === 0;
          const tooCloseLast = !isLast && nB > 7 && xForB(nB - 1) - x < 42;
          const showLbl = isLast || isFirst || (!tooCloseLast && idx % cmpLabelStep === 0);
          const anchor = isLast && nB > 1 ? 'end' : isFirst && nB > 1 ? 'start' : 'middle';
          const tx = isLast && nB > 1 ? Math.min(W - 4, x + 6) : isFirst && nB > 1 ? Math.max(padL - 2, x - 4) : x;
          return `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--line)" stroke-width="1" stroke-dasharray="2,2"/>
            ${showLbl ? `<text class="obs-axis-label mono" x="${tx.toFixed(1)}" y="${H - 7}" text-anchor="${anchor}">${esc(bk)}</text>` : ''}`;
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

  // =========================================================================
  // 16. Rendering: Module 7 — Quota Alignment & Cycle Budget
  // =========================================================================
  function fmtClockShort(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '';
    const d = new Date(Number(ms));
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function renderCycleDrillBtn(startMs, endMs) {
    if (startMs == null || endMs == null) return '';
    const s = Math.round(Number(startMs));
    const e = Math.round(Number(endMs));
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return '';
    return `<button type="button" class="quota-drill-btn" data-action="filter-cycle-range" data-start-ms="${s}" data-end-ms="${e}" data-stop-card title="${esc(t('quota.drillCycleTitle'))}">
      <svg class="icon" width="10" height="10" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3.5h12l-4.5 5.2v3.8l-3 1.3V8.7L2 3.5z"/></svg>
      <span>${esc(t('quota.drillCycleBtn'))}</span>
    </button>`;
  }

  function renderPool5hRail(s5, mode) {
    if (!s5 || s5.latestAnchor == null) return '';
    const coupling = s5.coupling || null;
    const boundBadge =
      coupling?.limitingWindow === '5h'
        ? `<span class="pill warn" style="font-size:9px;height:16px;padding:0 5px">${esc(t('quota.rail5hBound'))}</span>`
        : '';
    const drillBtn = renderCycleDrillBtn(s5.cycleWindowStart, s5.cycleResetAt);

    if (s5.cycleExpired) {
      const projRem = s5.projectedRemainingPct;
      if (s5.cycleState === 'awaiting_activity' && projRem == null) {
        return `
          <div class="quota-5h-rail">
            <div class="quota-5h-row">
              <div class="quota-5h-left">
                <span class="quota-5h-tag">5h</span>
                <span class="quota-5h-idle">${esc(t('quota.rail5hIdle'))}</span>
              </div>
            </div>
          </div>
        `;
      }
      const remForBar = projRem != null ? Math.max(0, Math.min(100, num(projRem))) : 100;
      const shownPct = mode === 'used' ? 100 - remForBar : remForBar;
      const fillPct = mode === 'used' ? 100 - remForBar : remForBar;
      const fillCls = remForBar <= 15 ? 'bad' : remForBar <= 35 ? 'warn' : 'ok';
      const estCap =
        s5.estimation?.estimatedPoolUsd != null
          ? ` ${t('quota.rail5hEstCap', { usd: fmtUsd(s5.estimation.estimatedPoolUsd) })}`
          : '';
      const spanStr =
        s5.cycleWindowStart != null && s5.cycleResetAt != null
          ? `${fmtClockShort(s5.cycleWindowStart)}–${fmtClockShort(s5.cycleResetAt)}`
          : '';
      return `
        <div class="quota-5h-rail">
          <div class="quota-5h-row num mono">
            <div class="quota-5h-left">
              <span class="quota-5h-tag">5h</span>
              ${
                projRem != null
                  ? `<span class="quota-5h-pct">${esc(t('quota.projectedNow', { pct: fmtPctDirect(shownPct, 0.1) }))}</span>`
                  : `<span class="quota-5h-idle">${esc(t('quota.rail5hNewCycle', { usd: fmtUsd(s5.cycleSpendUsd) }))}</span>`
              }
              ${boundBadge}
            </div>
            <div class="quota-5h-right">
              ${spanStr ? `<span>${esc(spanStr)}</span>` : ''}
              ${projRem != null && s5.cycleSpendUsd > 0 ? `<span>${esc(fmtUsd(s5.cycleSpendUsd))}${esc(estCap)}</span>` : ''}
              ${drillBtn}
            </div>
          </div>
          ${projRem != null ? `<div class="quota-5h-bar"><div class="quota-5h-fill ${fillCls}" style="width:${fillPct.toFixed(1)}%"></div></div>` : ''}
        </div>
      `;
    }

    const latest = s5.latestAnchor;
    const remPct = num(latest.remainingPct ?? latest.remaining_pct, 0);
    const step = num(latest.precisionStep ?? latest.precision_step, 1);
    const shownPct = mode === 'used' ? 100 - remPct : remPct;
    const projRem = s5.projectedRemainingPct;
    const effRem = projRem != null ? Math.max(0, Math.min(100, num(projRem))) : remPct;
    const projShown = projRem != null ? (mode === 'used' ? 100 - effRem : effRem) : null;
    const fillPct = mode === 'used' ? 100 - effRem : effRem;
    const fillCls = effRem <= 15 ? 'bad' : effRem <= 35 ? 'warn' : 'ok';
    const estUsd = s5.estimation?.estimatedPoolUsd;
    const spanStr =
      s5.cycleWindowStart != null && s5.cycleResetAt != null
        ? `${fmtClockShort(s5.cycleWindowStart)}–${fmtClockShort(s5.cycleResetAt)}`
        : '';
    const spendVal = s5.cycleWindowStart != null ? num(s5.cycleSpendUsd, 0) : num(s5.spendSinceLastUsd, 0);
    const spendPart = `${fmtUsd(spendVal)}${estUsd != null ? ` ${t('quota.rail5hEstCap', { usd: fmtUsd(estUsd) })}` : ''}`;

    return `
      <div class="quota-5h-rail">
        <div class="quota-5h-row num mono">
          <div class="quota-5h-left">
            <span class="quota-5h-tag">5h</span>
            <span class="quota-5h-pct">${esc(mode === 'used' ? t('quota.used') : t('quota.remaining'))} ${fmtPctDirect(shownPct, step)}</span>
            ${projShown != null ? `<span class="quota-5h-proj">${esc(t('quota.projectedNow', { pct: fmtPctDirect(projShown, 0.1) }))}</span>` : ''}
            ${boundBadge}
          </div>
          <div class="quota-5h-right">
            ${spanStr ? `<span>${esc(spanStr)}</span>` : ''}
            <span>${esc(spendPart)}</span>
            ${drillBtn}
          </div>
        </div>
        <div class="quota-5h-bar"><div class="quota-5h-fill ${fillCls}" style="width:${fillPct.toFixed(1)}%"></div></div>
      </div>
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

    return `
      <div class="quota-coupling-row num">
        <div class="quota-coupling-main">
          <span style="font-weight:600;color:var(--fg-2)">${esc(t('quota.couplingLabel'))}</span>
          ${helpTip(t('quota.couplingHelp'))}
          ${
            ratio != null
              ? `<span class="mono" style="color:var(--fg)">${esc(t('quota.couplingVal', { pct: ratioPctStr }))}${derivedUsd != null ? ` <span style="color:var(--fg-muted)">${esc(t('quota.couplingUsd', { usd: fmtUsd(derivedUsd) }))}</span>` : ''}</span>`
              : ''
          }
          <span class="quota-coupling-src">${esc(srcLabel)}</span>
        </div>
        <button type="button" class="quota-drill-btn" data-action="edit-5h-ratio" data-pool="${esc(pool)}" data-ratio="${ratio != null ? ratio : ''}" ${ro ? 'disabled' : ''}>${esc(t('quota.couplingEditBtn'))}</button>
        ${editHtml}
      </div>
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
        const s5 = sums.find((s) => s.pool === pool && s.windowType === '5h' && s.latestAnchor != null);
        if (!s7 && !s5) continue;

        let rem7 = null;
        if (s7) {
          if (s7.cycleExpired) {
            rem7 = s7.cycleState === 'awaiting_activity' ? 100 : (s7.projectedRemainingPct ?? null);
          } else {
            rem7 = s7.projectedRemainingPct ?? s7.latestAnchor?.remainingPct ?? null;
          }
        }
        let rem5 = null;
        if (s5) {
          if (s5.cycleExpired) {
            rem5 = s5.cycleState === 'awaiting_activity' ? 100 : (s5.projectedRemainingPct ?? null);
          } else {
            rem5 = s5.projectedRemainingPct ?? s5.latestAnchor?.remainingPct ?? null;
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
          const usd = s7?.estimation?.impliedRemainingUsd ?? 0;
          scored.push({ aid, score, usd: num(usd, 0) });
        }
      }
      if (scored.length < 2) return '';
      scored.sort((a, b) => b.score - a.score || b.usd - a.usd);
      if (scored[0].score < 20) return '';
      if (scored[0].score - scored[1].score < 3 && scored[0].usd < scored[1].usd * 1.15) return '';
      return scored[0].aid;
    };

    return {
      bestGeminiId: scorePool('gemini'),
      best3pId: scorePool('3p'),
      geminiRemByAcc,
    };
  }

  function renderSwitchHintBanner() {
    if (!isMultiAccountActive()) return '';
    const hint = state.autoQuota?.data?.switchHint;
    if (!hint || !hint.suggestedAccountId) return '';
    const liveCliId = state.accountsState?.activeBySource?.cli || 'default';
    if (hint.suggestedAccountId === liveCliId) return '';
    const sugName = getAccountDisplayName(hint.suggestedAccountId);
    const curName = getAccountDisplayName(hint.timelineAccountId || liveCliId);
    const msg =
      hint.reason === 'email_mismatch'
        ? t('accounts.switchHintEmail', { email: hint.email || 'CLI', suggested: sugName, current: curName })
        : t('accounts.switchHintReset', {
            pool: hint.matchedPool ? poolLabel(hint.matchedPool) : '7d',
            suggested: sugName,
            current: curName,
          });
    const ro = isReadOnlyMode();
    return `
      <div class="acc-switch-hint-bar" data-stop-card>
        <span>${esc(msg)}</span>
        <div class="acc-switch-hint-actions">
          ${
            !ro
              ? `<button type="button" class="btn-sm primary" data-action="apply-switch-hint" data-account-id="${esc(hint.suggestedAccountId)}">${esc(t('accounts.switchHintApply', { acc: sugName }))}</button>
                 <button type="button" class="btn-sm" data-action="dismiss-switch-hint">${esc(t('accounts.switchHintDismiss'))}</button>`
              : ''
          }
        </div>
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
      const switchHintHtml = renderSwitchHintBanner();
      const accCardsHtml = qd.byAccount
        .map((entry) => {
          const acc = entry.account || {};
          const accAllSums = Array.isArray(entry.summaries) ? entry.summaries : [];
          const poolPairs = ['gemini', '3p']
            .map((p) => ({
              pool: p,
              s7: accAllSums.find((s) => s.pool === p && s.windowType === '7d' && s.latestAnchor != null) || null,
              s5: accAllSums.find((s) => s.pool === p && s.windowType === '5h' && s.latestAnchor != null) || null,
            }))
            .filter((x) => x.s7 || x.s5);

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
              ? `<span class="pill ok" style="font-size:9px">${esc(t('accounts.bestBothPill'))}</span>`
              : isBestG
                ? `<span class="pill ok" style="font-size:9px">${esc(t('accounts.bestGeminiPill'))}</span>`
                : isBest3
                  ? `<span class="pill ok" style="font-size:9px">${esc(t('accounts.best3pPill'))}</span>`
                  : '';
          const chipsHtml = poolPairs.length
            ? `<div class="quota-acc-chips">${poolPairs
                .map(({ pool, s7, s5 }) => {
                  const prim = s7 || s5;
                  const fmtChipVal = (s) => {
                    if (!s) return '';
                    if (s.cycleExpired) {
                      if (s.projectedRemainingPct != null) {
                        const p = mode === 'used' ? 100 - num(s.projectedRemainingPct) : num(s.projectedRemainingPct);
                        return `~${fmtPctDirect(p, 0.1)}`;
                      }
                      return s.windowType === '5h' && s.cycleState === 'awaiting_activity'
                        ? (mode === 'used' ? '0%' : '100%')
                        : t('quota.statusNewCycle');
                    }
                    const l = s.latestAnchor;
                    const rem = num(l.remainingPct ?? l.remaining_pct, 0);
                    const step = num(l.precisionStep ?? l.precision_step, 1);
                    return fmtPctDirect(mode === 'used' ? 100 - rem : rem, step);
                  };
                  const sub5hHtml =
                    s7 && s5
                      ? `<span class="quota-acc-chip-sub">5h ${esc(fmtChipVal(s5))}</span>`
                      : '';
                  if (prim.cycleExpired) {
                    return `<div class="quota-acc-chip num">
                      <span>${esc(poolLabel(pool))} · ${esc(prim.windowType)}</span>
                      <span><span class="pill warn" style="font-size:10px">${esc(t('quota.statusNewCycle'))}</span>${sub5hHtml}</span>
                    </div>`;
                  }
                  const estUsd = prim.estimation?.estimatedPoolUsd;
                  return `<div class="quota-acc-chip num mono">
                    <span>${esc(poolLabel(pool))} · ${esc(prim.windowType)}</span>
                    <span><strong>${esc(fmtChipVal(prim))}</strong>${estUsd != null ? ` · ~${fmtUsd(estUsd)}` : ''}${sub5hHtml}</span>
                  </div>`;
                })
                .join('')}</div>`
            : `<div class="muted-note" style="font-size:11px">${esc(t('accounts.quotaNoAnchors'))}</div>`;

          return `
            <button type="button" class="quota-acc-card" data-action="select-account" data-account-id="${esc(acc.id)}" data-stop-card>
              <div class="quota-acc-card-head">
                <span class="quota-acc-card-name">
                  <span class="acc-dot" style="background:${safeColor(acc.color)}"></span>
                  <span class="truncate">${esc(acc.name || acc.id)}</span>
                </span>
                <span style="display:inline-flex;align-items:center;gap:4px;flex:none">
                  ${recBadgeHtml}
                  ${actTags.length ? `<span class="pill accent" style="font-size:9.5px">${esc(actTags.join(' '))}</span>` : `<span class="muted-note" style="font-size:10px">${esc(t('accounts.quotaDrillDown'))}</span>`}
                </span>
              </div>
              ${chipsHtml}
            </button>
          `;
        })
        .join('');

      let html = `${switchHintHtml}<div class="quota-acc-overview">${accCardsHtml}</div>`;
      if (expanded) {
        html += renderQuotaExpanded([], [], mode, { overviewOnly: true });
      }
      return { badges: headerBadges, body: html };
    }

    const poolEntries = ['gemini', '3p']
      .map((p) => {
        const s7 = summaries.find((s) => s.pool === p && s.windowType === '7d') || null;
        const s5 = summaries.find((s) => s.pool === p && s.windowType === '5h') || null;
        const has7 = Boolean(s7 && s7.latestAnchor != null);
        const has5 = Boolean(s5 && s5.latestAnchor != null);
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
        .map(({ prim: s, sub5h }) => {
          const rail5hHtml = sub5h ? renderPool5hRail(sub5h, mode) : '';
          const drillBtnHtml = renderCycleDrillBtn(s.cycleWindowStart, s.cycleResetAt);

          if (s.cycleExpired) {
            const expStatus =
              s.cycleState === 'awaiting_activity'
                ? t('quota.cycleAwaiting')
                : t('quota.cycleExpiredNew', { usd: fmtUsd(s.cycleSpendUsd) });
            const infSpanHtml =
              s.cycleWindowStart != null && s.cycleResetAt != null
                ? `<span class="quota-cycle-wrap"><span class="quota-cycle-span num mono">${esc(
                    t('quota.cycleWindowInferred', {
                      start: fmtTimeShort(s.cycleWindowStart),
                      end: fmtTimeShort(s.cycleResetAt),
                    })
                  )}</span>${drillBtnHtml}</span>`
                : '';
            const prevRefHtml =
              s.previousCycleEstimation?.estimatedPoolUsd != null
                ? `<span class="quota-ref-note num mono">${esc(
                    t('quota.prevCycleRef', { usd: fmtUsd(s.previousCycleEstimation.estimatedPoolUsd) })
                  )}</span>`
                : '';
            return `
              <div class="quota-pool-card">
                <div class="quota-pool-top">
                  <div class="quota-pool-top-left">
                    <span class="pill accent">${esc(poolLabel(s.pool))} · ${esc(s.windowType)}</span>
                    <span class="pill warn">${esc(t('quota.statusNewCycle'))}</span>
                  </div>
                  ${prevRefHtml}
                </div>
                <div class="quota-meta-row num mono">
                  <span class="quota-spend-inline" style="color:var(--fg-2);font-weight:500">${esc(expStatus)}</span>
                  ${infSpanHtml}
                </div>
                ${rail5hHtml}
              </div>
            `;
          }

          const latest = s.latestAnchor;
          const remPct = num(latest.remainingPct ?? latest.remaining_pct, 0);
          const step = num(latest.precisionStep ?? latest.precision_step, 1);
          const capAt = num(latest.capturedAt ?? latest.captured_at, 0);
          const shownPct = mode === 'used' ? 100 - remPct : remPct;
          const projRem = s.projectedRemainingPct;
          const projShown = projRem != null ? (mode === 'used' ? 100 - num(projRem) : num(projRem)) : null;

          let paceBadge = '';
          if (s.evenUsePaceRatio != null && Number.isFinite(Number(s.evenUsePaceRatio))) {
            const pr = Number(s.evenUsePaceRatio);
            const cls = pr > 1.3 ? 'bad' : pr > 1.05 ? 'warn' : 'ok';
            const lbl = pr > 1.3 ? t('quota.paceFastBad') : pr > 1.05 ? t('quota.paceFastWarn') : t('quota.paceOk');
            paceBadge = `<span class="pill ${cls} num">${esc(t('quota.paceLabel', { ratio: pr.toFixed(2), lbl }))}</span>`;
          }

          const conflictBadge = s.resetConflict
            ? `<span class="pill warn" title="${esc(t('quota.resetConflictHint'))}">${esc(t('quota.resetConflictBadge'))}</span>`
            : '';
          const bootBadge = s.estimation?.originBootstrap
            ? `<span class="pill accent">${esc(t('quota.originBootBadge'))}</span>`
            : '';
          const bound7dBadge =
            sub5h && s.coupling?.limitingWindow === '7d'
              ? `<span class="pill warn">${esc(t('quota.rail7dBound'))}</span>`
              : '';

          const cycleSpanHtml =
            s.cycleWindowStart != null && s.cycleResetAt != null
              ? `<span class="quota-cycle-wrap"><span class="quota-cycle-span num mono">${esc(
                  t(s.cycleInferred ? 'quota.cycleWindowInferred' : 'quota.cycleWindow', {
                    start: fmtTimeShort(s.cycleWindowStart),
                    end:
                      s.cycleInferred &&
                      s.cycleResetEarliest != null &&
                      s.cycleResetLatest != null &&
                      s.cycleResetLatest - s.cycleResetEarliest > 30 * 60 * 1000
                        ? `${fmtTimeShort(s.cycleResetEarliest)}~${fmtTimeShort(s.cycleResetLatest)}`
                        : fmtTimeShort(s.cycleResetAt),
                  })
                )}</span>${drillBtnHtml}</span>`
              : '';

          const hasCycleSpend = s.cycleSpendUsd != null && s.cycleWindowStart != null;
          const tailUsd = num(s.spendSinceLastUsd, 0);
          let spendText = '';
          let spendTip = '';
          if (hasCycleSpend) {
            const cycUsd = num(s.cycleSpendUsd, 0);
            const showTailSuffix = tailUsd >= 0.005 && Math.abs(tailUsd - cycUsd) >= 0.005;
            spendText = showTailSuffix
              ? `${t('quota.cycleTotalSpend', { usd: fmtUsd(cycUsd) })} (${t('quota.sinceAnchorShort', { usd: fmtUsd(tailUsd) })})`
              : t('quota.cycleTotalSpend', { usd: fmtUsd(cycUsd) });
            spendTip = t('quota.spendBreakdownTip', { cycle: fmtUsd(cycUsd), since: fmtUsd(tailUsd) });
          } else {
            spendText = t('quota.spentSince', { usd: fmtUsd(tailUsd) });
          }

          return `
            <div class="quota-pool-card">
              <div class="quota-pool-top">
                <div class="quota-pool-top-left">
                  <span class="pill accent">${esc(poolLabel(s.pool))} · ${esc(s.windowType)}</span>
                  ${bootBadge}
                  ${bound7dBadge}
                  ${conflictBadge}
                </div>
                <span class="muted-note num" style="font-size:10.5px;flex:none">${fmtRelTime(capAt)}</span>
              </div>
              <div class="quota-hero-row">
                <span class="quota-pct num mono">${esc(mode === 'used' ? t('quota.used') : t('quota.remaining'))} ${fmtPctDirect(shownPct, step)}</span>
                ${paceBadge}
                ${projShown != null ? `<span class="quota-proj num mono">${esc(t('quota.projectedNow', { pct: fmtPctDirect(projShown, 0.1) }))}</span>` : ''}
              </div>
              <div class="quota-meta-row num mono">
                <span class="quota-spend-inline"${spendTip ? ` title="${esc(spendTip)}"` : ''}>${esc(spendText)}</span>
                ${cycleSpanHtml}
              </div>
              ${rail5hHtml}
            </div>
          `;
        })
        .join('')}</div>`;
    } else {
      compactHtml = `<div class="muted-note">${esc(t('quota.emptyDesc'))}</div>`;
    }

    let html = renderSwitchHintBanner() + compactHtml;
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
          const drillBtnHtml = renderCycleDrillBtn(s.cycleWindowStart, s.cycleResetAt);

          if (s.cycleExpired) {
            const expStatus =
              s.cycleState === 'awaiting_activity'
                ? t('quota.cycleAwaiting')
                : t('quota.cycleExpiredNew', { usd: fmtUsd(s.cycleSpendUsd) });
            const infSpanHtml =
              s.cycleWindowStart != null && s.cycleResetAt != null
                ? `<div class="quota-cycle-wrap"><span class="quota-cycle-span num mono">${esc(
                    t('quota.cycleWindowInferred', {
                      start: fmtTimeShort(s.cycleWindowStart),
                      end: fmtTimeShort(s.cycleResetAt),
                    })
                  )}</span>${drillBtnHtml}</div>`
                : '';
            const prevRef = s.previousCycleEstimation;
            const prevRefHtml =
              prevRef?.estimatedPoolUsd != null
                ? `<div class="quota-ref-note num mono">${esc(
                    t('quota.prevCycleRef', { usd: fmtUsd(prevRef.estimatedPoolUsd) })
                  )}${
                    prevRef.cycleWindowStart != null && prevRef.cycleResetAt != null
                      ? ` (${fmtTimeShort(prevRef.cycleWindowStart)} → ${fmtTimeShort(prevRef.cycleResetAt)})`
                      : ''
                  }</div>`
                : '';
            return `
              <div class="est-card">
                <div class="est-head">
                  <div class="est-head-left">
                    <span style="font-weight:600;font-size:12px">${esc(t('quota.impliedTitle', { pool: poolLabel(s.pool), wt: s.windowType }))}</span>
                  </div>
                  <span class="pill warn">${esc(t('quota.statusNewCycle'))}</span>
                </div>
                ${infSpanHtml}
                <div class="muted-note num" style="color:var(--fg-2)">${esc(expStatus)}</div>
                ${prevRefHtml}
                ${couplingHtml}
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
            ? `<span class="pill accent">${esc(t('quota.originBootBadge'))}</span>`
            : cal
              ? `
                <span class="pill ${activeSubset !== 'base' ? 'accent' : 'outline'}">${esc(calibSubsetLabel(activeSubset))}</span>
                ${helpTip(t('quota.calibBadgeHelp'))}
              `
              : '';

          const conflictBadgeHtml = s.resetConflict
            ? `<span class="pill warn" title="${esc(t('quota.resetConflictHint'))}">${esc(t('quota.resetConflictBadge'))}</span>`
            : '';

          const weightStripHtml =
            !isBoot && cal && activeSubset !== 'base' && activeSubObj ? renderCalibWeightStrip(activeSubObj) : '';
          const calibLabHtml = !isBoot && cal ? buildCalibrationLabHtml(s, cal) : '';

          const estCycleHtml =
            s.cycleWindowStart != null && s.cycleResetAt != null
              ? `<div class="quota-cycle-wrap"><span class="quota-cycle-span num mono">${esc(
                  t('quota.cycleWindow', {
                    start: fmtTimeShort(s.cycleWindowStart),
                    end: fmtTimeShort(s.cycleResetAt),
                  })
                )} · ${esc(t('quota.cycleTotalSpend', { usd: fmtUsd(s.cycleSpendUsd ?? e.cycleSpendUsd ?? e.windowSpendUsd) }))}</span>${drillBtnHtml}</div>`
              : '';

          const ciText =
            e.ciLowUsd != null && e.ciHighUsd != null
              ? `95% CI [${fmtUsd(e.ciLowUsd)}, ${fmtUsd(e.ciHighUsd)}]`
              : e.ciLowUsd != null
                ? `95% CI ${t('quota.ciOpenHigh', { low: fmtUsd(e.ciLowUsd) })}`
                : '';

          const refLineHtml =
            !isBoot && e.cycleOriginRefPoolUsd != null
              ? `<div class="quota-ref-note num mono">${esc(t('quota.cycleOriginRef', { usd: fmtUsd(e.cycleOriginRefPoolUsd) }))}</div>`
              : '';

          return `
            <div class="est-card">
              <div class="est-head">
                <div class="est-head-left">
                  <span style="font-weight:600;font-size:12px">${esc(t('quota.impliedTitle', { pool: poolLabel(s.pool), wt: s.windowType }))}</span>
                  ${calibBadgeHtml}
                  ${conflictBadgeHtml}
                </div>
                <span class="pill ${st.cls}">${esc(st.text)}</span>
              </div>
              ${estCycleHtml}
              ${
                e.status === 'calibrating'
                  ? `
                    ${
                      e.estimatedPoolUsd != null
                        ? `<div class="est-total num mono" style="opacity:0.78">~${fmtUsd(e.estimatedPoolUsd)} <span class="muted-note" style="font-size:11px;font-weight:400">(${esc(st.text)})</span></div>`
                        : ''
                    }
                    <div class="est-stat-row num mono">
                      <span class="est-stat-chip">${esc(t('quota.calObservedDelta', { du: deltaPct.toFixed(2) }))}</span>
                      <span class="est-stat-chip">${esc(t('quota.calSegCount', { seg: num(e.segmentsUsed) }))}</span>
                      <span class="est-stat-chip">${esc(t('quota.cycleTotalSpend', { usd: fmtUsd(e.cycleSpendUsd ?? e.windowSpendUsd) }))}</span>
                    </div>
                    <div class="muted-note" style="font-size:11px;line-height:1.4">${esc(t('quota.calNextHint'))}</div>
                  `
                  : `
                    <div class="est-total num mono">~${fmtUsd(e.estimatedPoolUsd)} <span class="muted-note" style="font-size:11px;font-weight:400">${esc(ciText)}${!isBoot && activeSubset !== 'base' ? ` · ${esc(t('quota.mixEqHint'))}` : ''}</span></div>
                    <div class="chart-caption-row num">
                      <span>${esc(t('quota.effDelta', { du: deltaPct.toFixed(2), seg: num(e.segmentsUsed), usd: fmtUsd(isBoot ? (e.cycleSpendUsd ?? e.windowSpendUsd) : e.windowSpendUsd) }))}</span>
                      <span>${esc(t('quota.impliedRem', { usd: e.impliedRemainingUsd != null ? fmtUsd(e.impliedRemainingUsd) : '—' }))}</span>
                    </div>
                    ${isBoot ? `<div class="muted-note" style="font-size:10.5px;line-height:1.4">${esc(t('quota.originBootHint'))}</div>` : ''}
                    ${refLineHtml}
                  `
              }
              ${couplingHtml}
              ${weightStripHtml}
              ${
                mix.length
                  ? `<div class="top-models-pills">${mix.map((m) => `<span class="pill outline num">${esc(m.canonicalId)} ${(num(m.share) * 100).toFixed(0)}%</span>`).join('')}</div>`
                  : ''
              }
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
          let spanText = '';
          if (s.cycleWindowStart != null && s.cycleResetAt != null) {
            spanText = s.cycleInferred
              ? t('quota.cycleWindowInferred', {
                  start: fmtTimeShort(s.cycleWindowStart),
                  end: fmtTimeShort(s.cycleResetAt),
                })
              : t('quota.cycleWindow', {
                  start: fmtTimeShort(s.cycleWindowStart),
                  end: fmtTimeShort(s.cycleResetAt),
                });
          } else {
            spanText = t('quota.poolCycleNoReset');
          }
          const grpDrill = renderCycleDrillBtn(s.cycleWindowStart, s.cycleResetAt);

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
                <span class="quota-cycle-span num mono">${esc(spanText)}</span>
                ${grpDrill ? `<span style="margin-left:auto">${grpDrill}</span>` : ''}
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
            ${winFilterHtml}
          </div>
          ${
            state.quotaCurrentOpen
              ? currentGroups.length > 0
                ? currentHtml
                : `<div class="muted-note" style="font-size:11px">${esc(t('quota.noCurrentAnchors'))}</div>`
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
                      <div class="older-cycles-body">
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

    for (const m of models) {
      const name = shortModelName(m.canonicalId);
      if (m.isAnchor) {
        items.push(`<span class="calib-weight-item num"><strong>${esc(name)}</strong> 1.00× (${esc(t('quota.stripBase'))})</span>`);
      } else if (m.fitted) {
        items.push(
          `<span class="calib-weight-item num"><strong>${esc(name)}</strong> ${esc(fmtMultWithSe(m))}${m.clamped ? `<span class="calib-clamp-tag">${esc(t('quota.clamped'))}</span>` : ''}</span>`
        );
      }
    }
    if (cache?.fitted) {
      items.push(
        `<span class="calib-weight-item num"><strong>${esc(t('quota.stripCache'))}</strong> ${esc(fmtMultWithSe(cache))}${cache.clamped ? `<span class="calib-clamp-tag">${esc(t('quota.clamped'))}</span>` : ''}</span>`
      );
    }
    if (output?.fitted) {
      items.push(
        `<span class="calib-weight-item num"><strong>${esc(t('quota.stripOutput'))}</strong> ${esc(fmtMultWithSe(output))}${output.clamped ? `<span class="calib-clamp-tag">${esc(t('quota.clamped'))}</span>` : ''}</span>`
      );
    }

    const expBadge = subsetObj?.exploratory
      ? `<span class="pill warn" data-tip="${esc(
          t('quota.exploratoryTip', {
            reason: formatCalibReason(subsetObj.autoReasonCode, subsetObj.autoReasonParams, subsetObj.autoReason) || t('quota.subsetIneligible')
          })
        )}">${esc(t('quota.exploratoryBadge'))}</span>`
      : '';

    const maeText =
      subsetObj?.maePp != null && Number.isFinite(Number(subsetObj.maePp))
        ? `<span class="calib-mae-chip num">${esc(t('quota.maeStrip', { mae: num(subsetObj.maePp).toFixed(2) }))}</span>`
        : '';

    if (!items.length && !maeText && !expBadge) return '';
    return `
      <div class="calib-weight-strip">
        ${items.join('<span class="calib-weight-sep">·</span>')}
        ${expBadge}
        ${maeText}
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

    return `
      <div class="calib-lab-wrap">
        <button type="button" class="calib-lab-toggle ${isOpen ? 'open' : ''}" data-action="toggle-calib-lab" data-key="${esc(labKey)}" aria-expanded="${isOpen}">
          <span class="calib-lab-toggle-left">
            <span>${esc(t('quota.labTitle'))}</span>
            <span class="pill outline num">${esc(t('quota.labSummary', { rec: calibSubsetShort(recSubset), n: num(cal.segmentsCount, 0) }))}${esc(manualTag)}</span>
            ${renderCalibSmoothingPill(summary, cal)}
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
      { key: 'M', label: t('quota.factorM') },
      { key: 'C', label: t('quota.factorC') },
      { key: 'O', label: t('quota.factorO') }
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

        const tipLines = [fd.label];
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

    const W = 360;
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

  // =========================================================================
  // 16b. Rendering: Module 8 — Request Log & Speed
  // =========================================================================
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
    const badges = `
      <span class="pill outline num">${num(tot.requests).toLocaleString()}</span>
      ${tps.decode != null ? `<span class="pill accent num mono">${fmtTps(tps.decode)} / ${fmtTps(tps.e2e)} t/s</span>` : ''}
    `;

    const latest = rs.latestRequest;
    const latestHtml = latest
      ? (() => {
          const hitPct = Math.round(num(latest.hitRatio, 0) * 100);
          const hitCls = latest.cold ? 'bad' : hitPct >= 70 ? 'ok' : hitPct >= 30 ? 'warn' : 'bad';
          return `
            <div class="req-latest-strip num">
              <span class="muted-note" style="flex:none">${esc(t('reqSpeed.latestPrefix'))}</span>
              <span class="truncate" style="font-weight:500;flex:1 1 50px">${esc(shortModelName(latest.canonicalModelId))}</span>
              <span class="pill ${hitCls}" style="font-size:9.5px;height:15px;padding:0 4px;flex:none">${hitPct}%</span>
              <span class="muted-note mono" style="flex:none">${fmtLatencyMs(latest.ttftMs)}</span>
              <span class="mono" style="font-weight:600;flex:none">${fmtTps(latest.decodeTps)}/${fmtTps(latest.e2eTps)}</span>
              <span class="mono" style="margin-left:auto;flex:none">${fmtUsd(latest.costUsd, 3)}</span>
            </div>
          `;
        })()
      : '';

    let html = `
      <div class="req-kpi-grid">
        <div class="req-kpi-tile">
          <div class="req-kpi-head"><span>${esc(t('reqSpeed.kpiRequests'))}</span></div>
          <div class="req-kpi-line num mono">
            <strong>${num(tot.requests).toLocaleString()}</strong>
            <span class="req-kpi-sub">· ${esc(t('reqSpeed.hitShort'))} ${fmtPct(tot.hitRatio)}</span>
          </div>
        </div>
        <div class="req-kpi-tile">
          <div class="req-kpi-head"><span>${esc(t('reqSpeed.kpiTtft'))}</span><span class="muted-note">P50</span></div>
          <div class="req-kpi-line num mono">
            <strong>${fmtLatencyMs(avg.p50TtftMs ?? avg.avgTtftMs)}</strong>
            <span class="req-kpi-sub">· ${esc(t('reqSpeed.kpiTtftSub', { p50: fmtLatencyMs(avg.p50TtftMs), avg: fmtLatencyMs(avg.avgTtftMs) }).split('·')[1]?.trim() || fmtLatencyMs(avg.avgTtftMs))}</span>
          </div>
        </div>
        <div class="req-kpi-tile">
          <div class="req-kpi-head"><span title="${esc(t('reqSpeed.kpiTps'))}">${esc(t('reqSpeed.kpiTps'))}</span><span class="muted-note" title="${esc(aggMode === 'p50' ? t('reqSpeed.aggP50') : t('reqSpeed.aggWeighted'))}">${esc(aggMode === 'p50' ? 'P50' : t('reqSpeed.aggWeightedShort'))}</span></div>
          <div class="req-kpi-line num mono">
            <strong>${fmtTps(tps.decode)}</strong>
            <span class="req-kpi-sub">/ ${fmtTps(tps.e2e)} t/s</span>
          </div>
        </div>
        <div class="req-kpi-tile">
          <div class="req-kpi-head"><span>${esc(t('reqSpeed.kpiOutCost'))}</span><span class="muted-note mono">${fmtTokens(tot.totalOut)}</span></div>
          <div class="req-kpi-line num mono">
            <strong>${fmtUsd(tot.costUsd)}</strong>
            <span class="req-kpi-sub">· ${fmtUsd(avg.avgCostUsd, 3)}/req</span>
          </div>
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
                 <span class="pill outline" style="font-size:9px;height:15px;padding:0 4px">${srcTag}</span>
                 ${it.longContext ? '<span class="pill warn" style="font-size:9px;height:15px;padding:0 4px">&gt;200k</span>' : ''}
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

  // =========================================================================
  // 17. Rendering: Main Modules Grid
  // =========================================================================
  function renderGrid() {
    const order = state.config.moduleOrder || DEFAULT_CONFIG.moduleOrder;
    const enabledIds = order.filter((id) => ALL_MODULE_IDS.includes(id) && isModuleActiveForView(id));

    if (enabledIds.length === 0) {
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

    const cardsHtml = enabledIds
      .map((id) => {
        const expanded = isCardExpandedForView(id);
        const wideClass =
          expanded &&
          (id === 'calendar-trends' ||
            id === 'model-cost' ||
            id === 'cache-observatory' ||
            id === 'request-speed' ||
            id === 'quota-budget')
            ? 'span-wide'
            : '';
        const res = renderers[id](expanded);
        return `
          <section class="card ${expanded ? 'expanded' : ''} ${wideClass}" data-module="${esc(id)}">
            <div class="card-head" data-action="toggle-card" data-module="${esc(id)}" role="button" tabindex="0" aria-expanded="${expanded}">
              <div class="card-head-left">
                <h2 class="card-title">${esc(t(`modules.${id}.title`))}</h2>
                ${helpTip(t(`modules.${id}.headHelp`))}
                ${res.badges || ''}
              </div>
              <div class="card-head-right">
                <svg class="icon chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
              </div>
            </div>
            <div class="card-body">${res.body}</div>
          </section>
        `;
      })
      .join('');

    dom.modulesGrid.innerHTML = cardsHtml;
    syncPinnedObsPopover();
    syncObsScatterStripScroll();
  }

  // =========================================================================
  // 18. Rendering: Settings Drawer
  // =========================================================================
  function renderSettings() {
    if (!state.settingsOpen) return;

    const prevBodyScrollTop = dom.settingsBody.scrollTop;
    const prevPricingScrollEl = dom.settingsBody.querySelector('[data-pricing-scroll]');
    const prevPricingScrollTop = prevPricingScrollEl ? prevPricingScrollEl.scrollTop : 0;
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
                    <span class="pill ${m.source === 'override' ? 'accent' : 'outline'}">${esc(pricingSourceLabel(m.source))}</span>
                    ${m.promoLabel ? `<span class="pill warn promo-pill" data-tip="${esc(formatPromoLabel(m.promoLabel))}">${esc(t('settings.promoBadge'))}</span>` : ''}
                  </div>
                  <div style="display:flex;gap:4px">
                    <button type="button" class="btn-sm" data-action="toggle-edit-price" data-id="${esc(m.canonicalId)}" ${ro ? 'disabled' : ''}>${esc(isEditing ? t('common.cancel') : t('common.edit'))}</button>
                    ${m.source === 'override' ? `<button type="button" class="btn-sm danger" data-action="reset-price-override" data-id="${esc(m.canonicalId)}" ${ro ? 'disabled' : ''}>${esc(t('settings.restoreDefault'))}</button>` : ''}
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

    dom.settingsBody.innerHTML = `
      <section class="set-section">
        <div class="set-title-row">
          <h3 class="set-title">${esc(t('settings.langSection'))}</h3>
        </div>
        <div class="set-card">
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
        </div>
      </section>

      <section class="set-section">
        <div class="set-title-row">
          <h3 class="set-title">${esc(t('settings.modulesSection'))}</h3>
        </div>
        <div class="set-card">${modRows}</div>
      </section>

      <section class="set-section">
        <div class="set-title-row">
          <h3 class="set-title">
            <span>${esc(t('settings.sourcesSection'))}</span>
            ${helpTip(t('settings.sourcesHelp'))}
          </h3>
        </div>
        <div class="set-card">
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
        </div>
      </section>

      ${renderSettingsAccountsSection()}

      ${renderSettingsAutoQuotaSection()}

      <section class="set-section">
        <div class="set-title-row">
          <h3 class="set-title">${esc(t('settings.pricingSection'))}</h3>
        </div>
        <div class="set-card">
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
          <div style="border-top:1px solid var(--line);padding-top:8px">
            <button type="button" class="btn-sm" style="width:100%" data-action="toggle-pricing-list">
              ${esc(pr.expanded ? t('settings.collapsePricing') : t('settings.expandPricing'))}${pr.expanded && Array.isArray(pr.data?.models) ? ` (${pr.data.models.length})` : ''}
            </button>
          </div>
          ${pricingModelsHtml}
        </div>
      </section>

      ${renderSettingsUpdateSection()}
    `;

    dom.settingsBody.scrollTop = prevBodyScrollTop;
    if (prevPricingScrollTop > 0) {
      const nextPricingScrollEl = dom.settingsBody.querySelector('[data-pricing-scroll]');
      if (nextPricingScrollEl) nextPricingScrollEl.scrollTop = prevPricingScrollTop;
    }
  }

  function renderSettingsAccountsSection() {
    const ro = isReadOnlyMode();
    const st = state.accountsState || {
      accounts: [{ id: 'default', name: 'Default', color: ACCOUNT_PALETTE[0], note: '', archivedAt: null, isDefault: true }],
      activeAccounts: [{ id: 'default', name: 'Default', color: ACCOUNT_PALETTE[0], note: '', archivedAt: null, isDefault: true }],
      switches: [],
      multiAccountActive: false,
      unattributedTurns: 0
    };
    const as = state.accSettings;
    const accounts = Array.isArray(st.accounts) ? st.accounts : [];
    const switches = Array.isArray(st.switches) ? st.switches : [];
    const showRenameDefaultHint =
      accounts.length === 1 && accounts[0].id === 'default' && accounts[0].name === 'Default';

    const renderSwatches = (selectedColor, actionName) =>
      `<div class="acc-swatch-row">${ACCOUNT_PALETTE.map(
        (hex) =>
          `<button type="button" class="acc-swatch ${safeColor(selectedColor).toLowerCase() === hex ? 'active' : ''}" style="background:${hex}" data-action="${esc(actionName)}" data-color="${hex}" aria-label="${hex}" ${ro ? 'disabled' : ''}></button>`
      ).join('')}</div>`;

    const accountRowsHtml = accounts
      .map((a) => {
        const isArchived = a.archivedAt !== null;
        const isEditing = !ro && as.editingId === a.id;
        const isMerging = !ro && as.mergingId === a.id;
        const mergeTargets = accounts.filter((x) => x.id !== a.id);

        const editBoxHtml = isEditing
          ? `<form class="acc-inline-box" data-action="save-acc-edit" data-id="${esc(a.id)}">
               <div class="field">
                 <label>${esc(t('accounts.nameLabel'))}</label>
                 <input type="text" name="name" maxlength="48" value="${esc(as.editName)}" required>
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

        return `
          <div class="acc-list-row">
            <div class="acc-list-top">
              <div class="acc-list-name">
                <span class="acc-dot" style="background:${safeColor(a.color)}"></span>
                <span class="truncate">${esc(a.name)}</span>
                ${a.isDefault ? `<span class="pill outline" style="font-size:9.5px">${esc(t('accounts.defaultTag'))}</span>` : ''}
                ${isArchived ? `<span class="pill warn" style="font-size:9.5px">${esc(t('accounts.archivedTag'))}</span>` : ''}
              </div>
              <div style="display:flex;gap:4px;flex:none">
                <button type="button" class="btn-sm" data-action="toggle-acc-edit" data-id="${esc(a.id)}" ${ro || as.busy ? 'disabled' : ''}>${esc(isEditing ? t('common.cancel') : t('common.edit'))}</button>
                ${
                  !a.isDefault
                    ? `<button type="button" class="btn-sm" data-action="toggle-acc-archive" data-id="${esc(a.id)}" data-archived="${isArchived ? '0' : '1'}" ${ro || as.busy ? 'disabled' : ''}>${esc(isArchived ? t('accounts.restoreBtn') : t('accounts.archiveBtn'))}</button>
                       <button type="button" class="btn-sm danger" data-action="toggle-acc-merge" data-id="${esc(a.id)}" ${ro || as.busy ? 'disabled' : ''}>${esc(t('accounts.mergeBtn'))}</button>`
                    : ''
                }
              </div>
            </div>
            ${a.note ? `<div class="muted-note truncate" style="font-size:10.5px;padding-left:13px">${esc(a.note)}</div>` : ''}
            ${editBoxHtml}
            ${mergeBoxHtml}
          </div>
        `;
      })
      .join('');

    const switchesSectionHtml =
      st.multiAccountActive || switches.length > 0
        ? `
          <div style="border-top:1px solid var(--line);padding-top:8px;display:flex;flex-direction:column;gap:6px">
            <div class="acc-switches-head">
              <button type="button" class="acc-switches-toggle ${as.switchesOpen ? 'open' : ''}" data-action="toggle-acc-switches" aria-expanded="${as.switchesOpen}">
                <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <span>${esc(t('accounts.switchesTitle', { n: switches.length }))}</span>
              </button>
              <button type="button" class="btn-sm" data-action="open-acc-switch-from-settings" ${ro ? 'disabled' : ''}>${esc(t('accounts.backfillBtn'))}</button>
            </div>
            ${
              as.switchesOpen
                ? switches.length > 0
                  ? `<div class="acc-switch-list">${switches
                      .map((sw) => {
                        const acc = getAccountById(sw.accountId);
                        const srcLbl =
                          sw.source === 'all' ? 'ALL' : sw.source === 'cli' ? 'CLI' : 'IDE';
                        return `
                          <div class="acc-switch-row">
                            <div class="acc-switch-info">
                              <div class="acc-switch-top num">
                                <span class="acc-dot" style="background:${safeColor(acc?.color)}"></span>
                                <strong>${esc(getAccountDisplayName(sw.accountId))}</strong>
                                <span class="pill outline" style="font-size:9.5px">${srcLbl}</span>
                                <span class="muted-note mono">${esc(fmtTimeShort(sw.effectiveFromMs))}</span>
                              </div>
                              ${sw.note ? `<div class="muted-note truncate" style="font-size:10.5px">${esc(sw.note)}</div>` : ''}
                            </div>
                            <button type="button" class="btn-sm danger" data-action="delete-acc-switch" data-id="${esc(sw.id)}" ${ro || as.busy ? 'disabled' : ''}>${esc(t('accounts.deleteSwitch'))}</button>
                          </div>
                        `;
                      })
                      .join('')}</div>`
                  : `<div class="muted-note" style="font-size:11px">${esc(t('accounts.switchesEmpty'))}</div>`
                : ''
            }
          </div>
        `
        : '';

    return `
      <section class="set-section">
        <div class="set-title-row">
          <h3 class="set-title">
            <span>${esc(t('accounts.sectionTitle'))}</span>
            ${helpTip(t('accounts.sectionHelp'))}
          </h3>
          <span class="pill outline num">${accounts.length}</span>
        </div>
        <div class="set-card">
          ${!st.multiAccountActive ? `<div class="muted-note" style="font-size:11px;line-height:1.45">${esc(t('accounts.singleHint'))}</div>` : ''}
          <div>${accountRowsHtml}</div>
          ${
            !ro
              ? as.addOpen
                ? `<form class="acc-inline-box" data-action="create-account">
                     <strong style="font-size:11.5px">${esc(t('accounts.addTitle'))}</strong>
                     <div class="field">
                       <label for="set-acc-add-name">${esc(t('accounts.nameLabel'))}</label>
                       <input id="set-acc-add-name" type="text" name="name" maxlength="48" placeholder="${esc(t('accounts.namePlaceholder'))}" value="${esc(as.addName)}" required>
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
          ${switchesSectionHtml}
          ${num(st.unattributedTurns, 0) > 0 ? `<div class="muted-note" style="font-size:10.5px;border-top:1px solid var(--line);padding-top:6px">${esc(t('accounts.unattributedNote', { n: num(st.unattributedTurns, 0) }))}</div>` : ''}
        </div>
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
      (active && active.closest && active.closest('#settings-body input, #settings-body .req-dd-wrap')) ||
        settingsDdMounted
    );
    if (!editingSettings) renderSettings();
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
      if (res.quota) {
        state.quotaData = res.quota;
        if (Array.isArray(res.quota.byAccount)) state.quotaOverviewByAccount = res.quota.byAccount;
        state.quotaError = null;
      }
      const sr = res.syncResult || {};
      if (sr.ok) {
        if (sr.code === 'suspected_account_mismatch' && sr.switchHint?.suggestedAccountId) {
          aq.msg = t('accounts.syncSkippedMismatch', {
            acc: getAccountDisplayName(sr.switchHint.suggestedAccountId)
          });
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
          aq.msgTone = 'ok';
        }
      } else {
        aq.msg = formatAutoQuotaError(sr.code, sr.error);
        aq.msgTone = 'bad';
      }
    } catch (err) {
      aq.msg = err.message;
      aq.msgTone = 'bad';
    } finally {
      aq.syncing = false;
      if (state.settingsOpen) renderSettings();
      renderGrid();
    }
  }

  function renderQuotaAutoBar() {
    const cfg = state.config.autoQuota || DEFAULT_CONFIG.autoQuota;
    const aq = state.autoQuota;
    const st = aq.data;
    const ro = isReadOnlyMode();

    if (!cfg.enabled) {
      return `
        <div class="aq-quota-bar muted" data-stop-card>
          <span class="muted-note" style="font-size:11px">${esc(t('autoQuota.quotaBarOff'))}</span>
          <button type="button" class="aq-link-btn" data-action="open-settings-auto-quota">${esc(t('autoQuota.quotaBarGoSettings'))}</button>
        </div>
      `;
    }

    const hrs = Math.round((num(cfg.intervalMinutes, 120) / 60) * 10) / 10;
    const hasCliErr = Boolean(
      (st?.cli && (!st.cli.installed || !st.cli.ok)) || st?.lastStatus === 'error'
    );
    const gate = st?.gate;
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
      st?.cli && !st.cli.installed
        ? t('autoQuota.quotaBarWarn')
        : formatAutoQuotaError(st?.lastErrorCode || st?.cli?.status, st?.lastError || st?.cli?.error);

    const targetChipHtml =
      multiAcc && targetAccName
        ? `<span class="aq-target-chip" title="${esc(t('autoQuota.syncNowTargetTip', { acc: targetAccName }))}"><span class="aq-target-arrow">→</span><span class="acc-dot" style="background:${safeColor(targetAcc?.color)}"></span><span class="aq-target-name">${esc(targetAccName)}</span></span>`
        : '';

    const statusBadge = hasCliErr
      ? `<button type="button" class="pill warn aq-pill-btn" data-action="open-settings-auto-quota" title="${esc(warnLabel)}">⚠ ${esc(t('autoQuota.quotaBarWarn'))}</button>`
      : `<span class="aq-status-pill" title="${esc(tipStr)}"><span class="aq-dot ok"></span><span>${esc(t('autoQuota.quotaBarOn', { h: hrs }))}</span>${targetChipHtml}${targetLastSyncAt ? `<span class="muted-note num">· ${esc(lastStr)}</span>` : ''}</span>`;

    const syncBtnTitle =
      multiAcc && targetAccName ? ` title="${esc(t('autoQuota.syncNowTargetTip', { acc: targetAccName }))}"` : '';

    return `
      <div class="aq-quota-bar-wrap" data-stop-card>
        <div class="aq-quota-bar">
          ${statusBadge}
          <div style="display:flex;align-items:center;gap:6px;flex:none">
            <button type="button" class="btn-sm" data-action="sync-auto-quota-now"${syncBtnTitle} ${aq.syncing || ro ? 'disabled' : ''}>${esc(aq.syncing ? t('autoQuota.syncingBtn') : t('autoQuota.syncNowBtn'))}</button>
            <button type="button" class="aq-link-btn" data-action="open-settings-auto-quota">${esc(t('autoQuota.quotaBarGoSettings'))}</button>
          </div>
        </div>
        ${aq.msg ? `<div class="muted-note" style="font-size:10.5px;color:${aq.msgTone === 'bad' ? 'var(--bad)' : 'var(--ok)'}">${esc(aq.msg)}</div>` : ''}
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
      { value: '60', label: '1h' },
      { value: '120', label: '2h' },
      { value: '240', label: '4h' },
      { value: '360', label: '6h' },
      { value: '720', label: '12h' }
    ];
    const curIntervalVal = String(num(cfg.intervalMinutes, 120));
    const curIntervalItem = intervalItems.find((it) => it.value === curIntervalVal) || {
      value: curIntervalVal,
      label: `${Math.round((num(cfg.intervalMinutes, 120) / 60) * 10) / 10}h`
    };

    const providerItems = [
      { value: 'agy_cli', label: t('autoQuota.providerAgyCli') }
    ];

    let bodyHtml = '';
    if (cfg.enabled) {
      // 1. CLI readiness / status banner
      let cliStatusHtml = '';
      if (cli && !cli.installed) {
        const installCmd = guide?.command || 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
        const shellLbl = guide?.shellLabel || 'Terminal';
        const docsUrl = guide?.docsUrl || 'https://antigravity.google/docs/getting-started?tab=cli';
        cliStatusHtml = `
          <div class="aq-install-box">
            <div class="aq-install-head">
              <span class="pill warn">${esc(t('autoQuota.cliMissing'))}</span>
              <button type="button" class="btn-sm" data-action="probe-auto-quota" ${aq.probing || ro ? 'disabled' : ''}>${esc(aq.probing ? t('autoQuota.rechecking') : t('autoQuota.recheckBtn'))}</button>
            </div>
            <div class="muted-note" style="font-size:11px;line-height:1.45">${esc(t('autoQuota.installStep1', { shell: shellLbl }))}</div>
            <div class="aq-cmd-row">
              <code class="aq-cmd-code">${esc(installCmd)}</code>
              <button type="button" class="btn-sm" data-action="copy-aq-install-cmd" data-cmd="${esc(installCmd)}">${esc(aq.copyStatus || t('autoQuota.copyCmdBtn'))}</button>
            </div>
            <div class="muted-note" style="font-size:11px;line-height:1.45">${esc(t('autoQuota.installStep2'))}</div>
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
        const lastSyncStr =
          multiAcc && st?.lastSyncAt && st?.lastAccountId
            ? `${lastSyncBase} (${getAccountDisplayName(st.lastAccountId)})`
            : lastSyncBase;
        const summaryStr = Array.isArray(st?.lastSummary) && st.lastSummary.length > 0
          ? st.lastSummary
              .map((b) => `${poolLabel(b.pool)} ${b.windowType} ${fmtPctDirect(b.remainingPct, b.precisionStep ?? 0.01)}`)
              .join(' · ')
          : '';
        const errHtml = cliErrored && cli.error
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
              <div style="display:flex;gap:6px;flex:none">
                <button type="button" class="btn-sm" data-action="probe-auto-quota" ${aq.probing || ro ? 'disabled' : ''}>${esc(aq.probing ? t('autoQuota.rechecking') : t('autoQuota.recheckBtn'))}</button>
                <button type="button" class="btn-sm primary" data-action="sync-auto-quota-now"${syncBtnTitle} ${aq.syncing || ro ? 'disabled' : ''}>${esc(aq.syncing ? t('autoQuota.syncingBtn') : t('autoQuota.syncNowBtn'))}</button>
              </div>
            </div>
            <div class="muted-note num" style="font-size:11px">
              ${esc(t('autoQuota.lastSyncedAt', { time: lastSyncStr }))}${summaryStr ? ` · <span class="mono">${esc(summaryStr)}</span>` : ''}
            </div>
            ${aq.msg ? `<div class="muted-note" style="font-size:11px;color:${aq.msgTone === 'bad' ? 'var(--bad)' : 'var(--ok)'}">${esc(aq.msg)}</div>` : ''}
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
        if (gate.reason === 'near_switch') {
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
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('autoQuota.accountBindLabel'))}</span>
            </div>
            <div style="min-width:168px">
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

      bodyHtml = `
        ${cliStatusHtml}

        <div class="set-mod-row">
          <div class="set-mod-meta">
            <span class="set-mod-name">${esc(t('autoQuota.providerLabel'))}</span>
          </div>
          <div style="min-width:176px">
            ${renderCustomDropdown({
              id: 'set-aq-provider',
              label: providerItems[0].label,
              items: providerItems,
              activeVal: cfg.provider || 'agy_cli',
              pickAction: 'pick-aq-provider',
              alignRight: true,
              small: true,
              fullWidth: true,
              disabled: ro
            })}
          </div>
        </div>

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

        <div class="aq-thresh-grid">
          <div class="field">
            <label for="set-aq-min-turns">${esc(t('autoQuota.minTurnsLabel'))}</label>
            <input id="set-aq-min-turns" type="number" min="0" max="10000" step="1" value="${esc(num(cfg.minTurns, 20))}" data-action="set-aq-min-turns" ${ro ? 'disabled' : ''}>
          </div>
          <div class="field">
            <label for="set-aq-min-spend">${esc(t('autoQuota.minSpendLabel'))}</label>
            <input id="set-aq-min-spend" type="number" min="0" max="10000" step="0.5" value="${esc(num(cfg.minSpendUsd, 3))}" data-action="set-aq-min-spend" ${ro ? 'disabled' : ''}>
          </div>
        </div>

        ${gateLineHtml}
        ${accountBindHtml}

        <div class="set-mod-row">
          <div class="set-mod-meta">
            <span class="set-mod-name">${esc(t('autoQuota.include5hLabel'))}</span>
            <span class="set-mod-desc">${esc(t('autoQuota.include5hDesc'))}</span>
          </div>
          <label class="switch">
            <input type="checkbox" data-action="toggle-aq-include-5h" ${cfg.include5h ? 'checked' : ''} ${ro ? 'disabled' : ''}>
            <span class="switch-track"></span>
          </label>
        </div>

        <div class="field">
          <label for="set-aq-cli-path">${esc(t('autoQuota.cliPathLabel'))}</label>
          <input id="set-aq-cli-path" type="text" maxlength="320" placeholder="${esc(t('autoQuota.cliPathPlaceholder'))}" value="${esc(cfg.cliPath || '')}" data-action="set-aq-cli-path" ${ro ? 'disabled' : ''}>
        </div>
      `;
    }

    return `
      <section class="set-section" id="set-section-auto-quota">
        <div class="set-title-row">
          <h3 class="set-title">${esc(t('autoQuota.sectionTitle'))}</h3>
        </div>
        <div class="set-card">
          <div class="set-mod-row">
            <div class="set-mod-meta">
              <span class="set-mod-name">${esc(t('autoQuota.enableLabel'))}</span>
            </div>
            <label class="switch">
              <input type="checkbox" data-action="toggle-aq-enabled" ${cfg.enabled ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="aq-disclosure-box">
            <button type="button" class="aq-disclosure-toggle ${aq.disclosureOpen ? 'open' : ''}" data-action="toggle-aq-disclosure" aria-expanded="${aq.disclosureOpen}">
              <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
              <span>${esc(t('autoQuota.disclosureTitle'))}</span>
            </button>
            ${aq.disclosureOpen ? `<div class="aq-disclosure-body muted-note">${esc(t('autoQuota.disclosure'))}</div>` : ''}
          </div>
          ${bodyHtml}
        </div>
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
                  ? `<strong style="color:var(--accent)">v${esc(u.latestVersion)}</strong>${u.manualOnly ? ` <span class="pill outline" style="font-size:9.5px">${esc(t('update.manualOnlyBadge'))}</span>` : ''} · ${esc(t('update.lastChecked', { time: u.lastCheckedAt ? fmtTimeShort(u.lastCheckedAt) : t('update.neverChecked') }))}`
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
        ((active &&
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
        ((active && active.closest && active.closest('#settings-body input, #settings-body .req-dd-wrap')) ||
          settingsDdMounted)
    );
    const editingSwitchPop = Boolean(
      isBackground && active && active.closest && active.closest('#account-switch-popover')
    );
    if (!editingQuotaForm) renderGrid();
    if (!editingSettingsInput) renderSettings();
    if (!editingSwitchPop) renderAccountSwitchPopover();
  }

  // =========================================================================
  // 19. Interactive Event Handlers & Clipboard
  // =========================================================================
  function openSettings() {
    dismissHelpPin();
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
    state.settingsOpen = true;
    dom.btnSettings.setAttribute('aria-expanded', 'true');
    dom.settingsBackdrop.classList.remove('hidden');
    dom.settingsDrawer.classList.remove('hidden');
    renderSettings();
    dom.settingsDrawer.focus({ preventScroll: true });
    fetchUpdateStatus();
    if (state.config.autoQuota?.enabled) fetchAutoQuotaStatus();
    if (!state.pricing.data && !state.pricing.loading && !state.pricing.prefetching) {
      state.pricing.prefetching = true;
      getJson('/api/pricing')
        .then((d) => {
          if (!state.pricing.data) {
            state.pricing.data = d;
            if (state.settingsOpen) renderSettings();
          }
        })
        .catch(() => {})
        .finally(() => {
          state.pricing.prefetching = false;
        });
    }
  }

  function closeSettings() {
    dismissHelpPin();
    closeCustomDropdown();
    state.settingsOpen = false;
    dom.btnSettings.setAttribute('aria-expanded', 'false');
    dom.settingsBackdrop.classList.add('hidden');
    dom.settingsDrawer.classList.add('hidden');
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

  dom.btnRefresh.addEventListener('click', () => refreshAll(true));
  if (dom.btnThemeToggle) {
    dom.btnThemeToggle.addEventListener('click', () => {
      if (typeof window.__AGY_LENS_SET_THEME__ !== 'function') return;
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      window.__AGY_LENS_SET_THEME__(next);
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
        if (nextAcc === state.accountId) return;
        state.userChangedAccount = true;
        state.accountId = nextAcc;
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
        renderHeader();
        await saveConfigPatch({ defaultAccountId: nextAcc });
        await refreshAll(true);
      }
    });
  }

  if (dom.btnAccountSwitch) {
    dom.btnAccountSwitch.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (isReadOnlyMode()) return;
      dismissObsCellPopover();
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
        renderAccountSwitchPopover();
        return;
      }

      if (action === 'set-acc-sw-target') {
        const accId = actionEl.dataset.accountId || '';
        if (accId) {
          f.accountId = accId;
          f.preview = null;
          f.error = '';
          renderAccountSwitchPopover();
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
        const res = await postJson('/api/accounts/switch', {
          accountId: f.accountId,
          source: f.source,
          effectiveFromMs: resolved.ms,
          note: f.note.trim()
        });
        if (res.state) {
          state.accountsState = res.state;
          reconcileSelectedAccount();
        }
        f.note = '';
        f.preview = null;
        f.timeMode = 'now';
        state.accSwitchOpen = false;
        renderAll();
        await refreshAll(true);
      } catch (err) {
        f.error = err.message;
        renderAccountSwitchPopover();
      } finally {
        f.submitting = false;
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
        if (state.query.expandAll || state.query.expandSet) {
          state.localExpandedOverrides.set(mod, next);
          renderGrid();
          if (mod === 'request-speed' && next && state.reqSpeed.tab === 'requests') {
            fetchRequestsPage();
          }
          return;
        }
        state.config.expanded[mod] = next;
        renderGrid();
        if (mod === 'request-speed' && next && state.reqSpeed.tab === 'requests') {
          fetchRequestsPage();
        }
        await saveConfigPatch({ expanded: { [mod]: next } });
        return;
      }

      if (action === 'set-req-tab') {
        e.stopPropagation();
        const tab = actionEl.dataset.tab === 'speed' ? 'speed' : 'requests';
        state.reqSpeed.tab = tab;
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

      if (action === 'select-account') {
        e.stopPropagation();
        const accId = actionEl.dataset.accountId || 'all';
        state.userChangedAccount = true;
        state.accountId = accId;
        if (accId !== 'all') state.quotaForm.accountId = accId;
        if (isStandaloneMode()) state.selectedConversationId = '';
        state.sessionAccMenuOpen = false;
        state.sessionSwitchPreview = null;
        state.sessionAccError = '';
        state.selectedDay = null;
        state.quotaFormOpen = null;
        state.quotaNearSwitchWarn = null;
        state.reqSpeed.model = 'all';
        state.reqSpeed.page = 1;
        state.reqSpeed.expandedKey = '';
        renderHeader();
        await saveConfigPatch({ defaultAccountId: accId });
        await refreshAll(true);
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

      if (action === 'set-cal-metric') {
        state.calMetric = actionEl.dataset.metric;
        renderGrid();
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
          if (wt === '5h') {
            const has5h = (state.quotaData?.anchors || []).some((a) => (a.windowType ?? a.window_type) === '5h');
            if (has5h) state.quotaOlderOpen = true;
          }
          renderGrid();
        }
        return;
      }

      if (action === 'toggle-calib-lab') {
        const key = actionEl.dataset.key;
        if (!key) return;
        const currentlyOpen = actionEl.classList.contains('open');
        state.quotaLabOpenByKey.set(key, !currentlyOpen);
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
        state.quotaCurrentOpen = !state.quotaCurrentOpen;
        renderGrid();
        return;
      }

      if (action === 'toggle-older-anchors') {
        state.quotaOlderOpen = !state.quotaOlderOpen;
        renderGrid();
        return;
      }

      if (action === 'apply-switch-hint') {
        e.stopPropagation();
        if (isReadOnlyMode()) return;
        const targetAcc = String(actionEl.dataset.accountId || '').trim();
        if (!targetAcc) return;
        state.accFilterOpen = false;
        state.updatePopoverOpen = false;
        renderAccountFilterMenu();
        renderUpdatePopover();
        state.accSwitchForm.accountId = targetAcc;
        state.accSwitchForm.source = 'cli';
        state.accSwitchForm.timeMode = 'now';
        state.accSwitchForm.note = '';
        state.accSwitchForm.error = '';
        state.accSwitchForm.preview = null;
        state.accSwitchOpen = true;
        renderAccountSwitchPopover();
        return;
      }

      if (action === 'dismiss-switch-hint') {
        e.stopPropagation();
        if (state.autoQuota?.data) {
          state.autoQuota.data = { ...state.autoQuota.data, switchHint: null };
        }
        renderGrid();
        if (!isReadOnlyMode()) {
          postJson('/api/auto-quota/dismiss-hint', {}).catch(() => {});
        }
        return;
      }

      if (action === 'set-quota-win-filter') {
        e.stopPropagation();
        const w = actionEl.dataset.win;
        if (['all', '7d', '5h'].includes(w)) {
          state.quotaAnchorWinFilter = w;
          state.quotaShowAll5hOlder = false;
          renderGrid();
        }
        return;
      }

      if (action === 'toggle-all-5h-older') {
        e.stopPropagation();
        state.quotaShowAll5hOlder = true;
        renderGrid();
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
        const anchor = (state.quotaData?.anchors || []).find((a) => a.id === id);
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
          state.quotaData = await postJson('/api/quota/anchors/update', {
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
        const anchor = (state.quotaData?.anchors || []).find((a) => a.id === id);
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
          state.quotaData = await postJson('/api/quota/anchors/update', {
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
          state.quotaData = await postJson('/api/quota/anchors/delete', {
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
      const anchor = (state.quotaData?.anchors || []).find((a) => a.id === id);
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
      if (tgt.value === '5h') {
        const has5h = (state.quotaData?.anchors || []).some((a) => (a.windowType ?? a.window_type) === '5h');
        if (has5h) state.quotaOlderOpen = true;
      }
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
      state.quotaData = res;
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

    if (action === 'pick-aq-interval') {
      e.stopPropagation();
      state.openDropdown = '';
      if (isReadOnlyMode()) return;
      const mins = Math.max(15, Math.min(1440, Math.round(Number(actionEl.dataset.value) || 120)));
      state.config.autoQuota = { ...DEFAULT_CONFIG.autoQuota, ...(state.config.autoQuota || {}), intervalMinutes: mins };
      renderSettings();
      renderGrid();
      await saveConfigPatch({ autoQuota: { intervalMinutes: mins } });
      fetchAutoQuotaStatus();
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

    if (action === 'sync-auto-quota-now') {
      e.stopPropagation();
      await triggerAutoQuotaSync();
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
      } else {
        const found = state.pricing.data?.models?.find((m) => m.canonicalId === id);
        state.pricing.editingId = id;
        state.pricing.draft = found ? { ...found } : null;
      }
      renderSettings();
      return;
    }

    if (action === 'reset-price-override') {
      if (isReadOnlyMode()) return;
      const id = actionEl.dataset.id;
      try {
        state.pricing.data = await postJson('/api/pricing/overrides', {
          canonicalId: id,
          override: null
        });
        state.pricing.editingId = null;
        renderSettings();
        refreshAll(true);
      } catch (err) {
        state.pricing.syncMsg = t('settings.restoreFail', { msg: err.message });
        renderSettings();
      }
      return;
    }

    if (action === 'toggle-acc-add') {
      if (isReadOnlyMode()) return;
      state.accSettings.addOpen = true;
      state.accSettings.addColor = pickUnusedAccountColor();
      state.accSettings.error = '';
      state.accSettings.msg = '';
      renderSettings();
      const inp = dom.settingsBody.querySelector('#set-acc-add-name');
      if (inp) inp.focus();
      return;
    }

    if (action === 'cancel-acc-add') {
      state.accSettings.addOpen = false;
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
      state.accSettings.switchesOpen = !state.accSettings.switchesOpen;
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
      state.accSwitchForm.error = '';
      renderAccountSwitchPopover();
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
        if (res.state) {
          state.accountsState = res.state;
          reconcileSelectedAccount();
        }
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
  });

  dom.settingsBody.addEventListener('input', (e) => {
    const tgt = e.target;
    const as = state.accSettings;
    const createForm = tgt.closest?.('form[data-action="create-account"]');
    if (createForm) {
      if (tgt.name === 'name') as.addName = tgt.value;
      else if (tgt.name === 'note') as.addNote = tgt.value;
      else if (tgt.name === 'renameDefaultTo') as.renameDefaultTo = tgt.value;
      return;
    }
    const editForm = tgt.closest?.('form[data-action="save-acc-edit"]');
    if (editForm) {
      if (tgt.name === 'name') as.editName = tgt.value;
      else if (tgt.name === 'note') as.editNote = tgt.value;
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
  });

  dom.settingsBody.addEventListener('submit', async (e) => {
    const form = e.target.closest('form[data-action]');
    if (!form) return;
    const formAction = form.dataset.action;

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
          renameDefaultTo: renameDefaultTo || undefined
        });
        if (res.state) {
          state.accountsState = res.state;
          reconcileSelectedAccount();
        }
        as.addOpen = false;
        as.addName = '';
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
      as.busy = true;
      as.error = '';
      as.msg = '';
      renderSettings();
      try {
        const res = await postJson('/api/accounts/update', {
          id,
          name,
          color: as.editColor,
          note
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
      state.pricing.data = await postJson('/api/pricing/overrides', {
        canonicalId: id,
        override
      });
      state.pricing.editingId = null;
      state.pricing.draft = null;
      renderSettings();
      refreshAll(true);
    } catch (err) {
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

  function positionTooltip(clientX, clientY) {
    const pad = 10;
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
    const obsCell = e.target.closest?.('[data-obs-cell="1"]');
    if (obsCell) {
      if (!state.obsPinnedCell && !state.obsMetricMenuOpen && !state.obsGapMenuOpen) {
        showObsCellPopover(obsCell, false);
      }
      return;
    }
    const tipEl = e.target.closest?.('[data-tip]');
    if (!tipEl) return;
    if (tipEl.classList.contains('help-tip') || tipEl.dataset.tipAnchor === '1') {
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
      !e.target.closest?.('[data-action="open-acc-switch-from-settings"]')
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

  window.addEventListener('resize', () => {
    if (state.obsPinnedCell) syncPinnedObsPopover();
    if (state.update.popoverOpen) positionUpdatePopover();
    if (state.accSwitchOpen) positionAccountSwitchPopover();
    if (state.accFilterOpen) positionAccountFilterMenu();
  });
  window.addEventListener('scroll', () => {
    if (state.obsPinnedCell) syncPinnedObsPopover();
  }, true);

  const mqWide = window.matchMedia('(min-width: 680px)');
  mqWide.addEventListener('change', (ev) => {
    if (state.widePane !== ev.matches) {
      state.widePane = ev.matches;
      renderGrid();
    }
  });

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
    // Retry /api/config briefly so transient sidecar restart windows after self-update
    // never fall back to DEFAULT_CONFIG ('7d') when user saved e.g. '5h'.
    let lastCfgErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const cfgRes = await getJson('/api/config');
        normalizeConfigPayload(cfgRes);
        state.configLoaded = true;
        if (!state.userChangedRange) {
          state.rangeKey = state.config.defaultRange || '7d';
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

    // Load initial data before unveiling the grid so placeholder empty/7d frames do not flash.
    // Retry once automatically if initial analytics/session requests caught a restart blip.
    await refreshAll(true);
    if ((!state.configLoaded || state.analyticsError || state.sessionError) && !state.refreshing) {
      await new Promise((r) => setTimeout(r, 500));
      await refreshAll(true);
    }

    dom.loadingShell.classList.add('hidden');
    dom.app.classList.remove('hidden');
    state.booted = true;
    renderAll();
    if (state.query.openSettings) openSettings();
    resetRefreshTimer();
    fetchUpdateStatus();
  }

  boot();
})();
