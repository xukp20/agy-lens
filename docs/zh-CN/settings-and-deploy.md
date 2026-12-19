# 设置、多账号分账、自动更新与独立部署

[English](../settings-and-deploy.md) | **简体中文** · [← 返回 README](../../README.zh-CN.md)

本文介绍 **纯本地手动多账号**、**面板内自动更新**、**独立 Web / SSH 无桌面部署**与**本地数据架构**。

<p align="center">
  <img src="../../assets/screenshots/zh-CN/settings-drawer.png" alt="设置抽屉、安全边界与部署说明图" width="100%" />
</p>

---

## 1. 纯本地手动多账号（单账号默认静默）

AGY Lens 绝不通过读取 OAuth 凭据或宿主日志来猜测账号：

- **单账号零额外控件**：仅存在默认账号时，顶栏不会显示多余的账号筛选或切号按钮。
- **切号时间轴归属**：在 **设置 → 多账号与切号标注** 添加第 2 个账号后，自动解锁顶栏筛选与快速切号弹窗：
  - 支持按 `全部`、`仅 CLI`、`仅 Desktop` 分别切号。
  - 支持历史补录切号时间，保存前可一键**预览影响**（受影响轮次与会话数）。
  - 支持在实时上下文卡片上直接改绑单会话归属，或从某会话起点开始切号。
- **多账号余量推荐与设置页迷你进度条**：主界面「全部账号」视图提供按最近使用排序的紧凑多账号概览与余量推荐；**设置 → 多账号列表**在每个账号右侧对齐展示**迷你 `7d` 进度条与重置时间**（未进入新周期显示「已重置」），右侧搭配紧凑的编辑/归档/合并图标按钮。
- **严格隔离与持久化**：统计分析、`5h`/`7d` 额度周期、锚点校准、官方全局重置记录与缓存观测台跨号切换防护均按账号完全隔离，重建索引时完整保留。

## 2. 面板内自动更新与崩溃自动回滚

- **三档更新策略（`自动更新` | `仅提醒` | `关闭`）**：默认 `自动更新`——面板活跃时每 6h 检查一次公开 GitHub Releases，在隔离进程预下载并通过烟雾测试（`AGY_LENS_SMOKE=1`），随后在下次冷启动、闲置 10 分钟或手动点击后平滑应用；切为 `关闭` 即 100% 离线。
- **`manual-only` 小更新标记**：维护者在 GitHub Release 正文中放入 `<!-- agy-lens:manual-only -->` 即可跳过自动推送与顶栏徽标，仅在设置中按需手动升级。
- **防变砖 `boot.mjs` 引导**：文件替换在 `main.mjs` 加载前完成，杜绝前后端版本错位；若新版本连续 2 次启动失败会自动从备份回滚，设置中也提供手动回滚按钮。

## 3. 独立 Web 服务与 Headless SSH / CLI 模式

无需 Antigravity Desktop，仅依赖 Node.js 24+ 即可独立运行：

```bash
# 启动本地回环 Web 面板（默认 http://127.0.0.1:4318）
npx agy-lens serve

# 严格只读模式（所有写接口统一返回 HTTP 403）
npx agy-lens serve --read-only

# 无界面 CLI 状态汇总、脱敏报表导出、健康自检与按需 MCP Server
npx agy-lens status --json
npx agy-lens report --range 7d --format md
npx agy-lens doctor --deep --json
npx agy-lens mcp

# 多设备同步与账号管理 Agent CLI（完整 --json 输出）
npx agy-lens sync status --json
npx agy-lens sync now --json
npx agy-lens account list --json

# 反向代理子路径 + Token 鉴权部署
npx agy-lens serve --base-path /lens --trust-proxy --token "$AGY_LENS_TOKEN"
```

默认安全策略：
- 默认严格绑定 `127.0.0.1`，内置 DNS Rebinding 与路径穿越防护。
- 开箱支持 SSH 端口转发（`ssh -L 4318:127.0.0.1:4318 user@remote-host`）。

## 4. 本地数据流架构

```text
Antigravity 本地源库（严格只读）
  ├── ~/.gemini/antigravity/conversations/*.pb / *.db      (Desktop)
  └── ~/.gemini/antigravity-cli/conversations/*.db         (CLI)
                         │
                         ▼  WAL 感知增量 mtime/size 索引器
AGY Lens 独立本地数据目录（~/.gemini/antigravity/sidecar_data/agy-lens/lens_panel/data/）
  ├── telemetry_cache.db          (turns、账号、切号区间、quota_anchors)
  ├── settings.json               (模块顺序、额度融合配置、可选 autoQuota 配置)
  ├── ui_state.json               (服务端 UI 偏好：viewMode、themeMode、miniModules、自动切换阈值)
  ├── companion_server.json       (运行中的 127.0.0.1 伴随小窗端口发现文件)
  ├── pricing_overrides.json      (用户自定义模型单价覆写)
  ├── prefs_sync_state.json       (可选跨设备偏好与定价 CRDT 同步状态)
  ├── auto_quota_state.json       (可选 CLI 探测/同步状态与退避记录)
  └── update_state.json           (面板更新状态与回滚备份索引)
```

- 插件代码目录与用户数据目录物理隔离，升级或重装插件绝不触碰本地索引、多账号记录与额度锚点。
- 可选的 **自动额度对齐** 默认关闭，常规同步默认调用零 PTY 的官方 `agy login --status` + `agy usage --json`（仅未知档位或旧版 CLI 时内部按需回退临时隔离目录 PTY 探针）及严格只读被动 `cli_identity.json` 桥接（绝不自动改写用户 `~/.gemini/antigravity-cli/settings.json`）。

## 5. 极简模式、独立主题切换、UI 偏好持久化与 127.0.0.1 伴随小窗（`v1.15.0`）

<p align="center">
  <img src="../../assets/screenshots/zh-CN/mini-mode.png" alt="AGY Lens 暗色与亮色极简模式及组件自定义与独立伴随小窗" width="100%" />
</p>

- **服务端 UI 偏好持久化（`ui_state.json`）**：通过 `GET/PATCH /api/ui-state` 持久化全局视图偏好（`viewMode`、`themeMode`、`autoMiniEnabled`、`autoMiniBelowPx`、`autoExpandEnabled`、`autoExpandAbovePx`、`miniModules`、`miniStatsScope`、`activeTab`、`analyticsRange`、`selectedAccountFilter`、`collapsedSections`），侧栏重开即刻毫秒还原，同时**严格不持久化 `conversationId`**，切会话始终自动跟随宿主当前会话。
- **双向自适应极简模式（`≤ 310px` / `≥ 320px`）**：支持顶栏一键切换、`?mode=mini`，或默认在侧栏宽 `≤ 310px` 时自动折叠极简、拉宽至 `≥ 320px` 时自动恢复完整（两项阈值均可在 **自定义极简模式** 中独立开关）；极简与完整模式右上角 5 枚快捷按钮 1:1 严格对齐（`[主题] [极简/展开] [独立小窗] [刷新] [设置/自定义]`），内置常驻 **自动 / 亮色 / 暗色** 三态手动主题切换。
- **8 项可自由勾选的高密度组件**：包含 `accountHeader`、36px 顺时针 `liveContextRing` 上下文圆环、与完整版 Prompt Cache 同配色的 **68px SVG 堆叠 `cacheChart` 缓存诊断柱状图**（缓存读/未缓存/回落/冷启动 + `max` 与命中均值）、等高颜色区分的 `Gemini` / `第三方` 双轨 `7d`/`5h` `quotaDualBars`，以及支持 **`会话 / 5h / 今日`** 持久切换的统一 **用量统计** 卡片（`缓存 | 截断 | 请求 | 花费`、三色 Token 条与 `TTFT | TPS` + 互补时段汇总）。
- **127.0.0.1 独立伴随小窗服务**：可选开启仅监听本机回环的伴随 HTTP 服务（默认只读、零数据复制共享同一 Sidecar SQLite 实例、防 DNS 重绑定与跨站 CSRF），自动输出 `companion_server.json` 端口发现文件，并在远程/无桌面 Linux 下自动提供一键复制的 `ssh -N -L` 端口转发命令。
- **极速切会话与 SIGTERM 无缝自动拉起**：内置前端并行启动、索引化 SQL CTE 会话查询、写/索引失效驱动的短 TTL 读缓存，以及优雅刷盘后重抛 `SIGTERM` 让宿主 Supervisor 自动拉起 Sidecar（消除重连 502）。
- **v1.16 MCP 全局入口前置铺路**：`boot.mjs` 与 `updater.mjs` 已提前放行 `mcp_config.json` 与 `mcp/` 白名单，前端请求已收敛至可插拔 `api_client.js` 传输层。

## 6. 可折叠设置分组、增量引导条与三端内置 CLI 向导（`v1.17.0`–`v1.17.1`）

- **全分组可折叠并持久化**：界面语言、模块开关、数据源与索引、多账号、自动额度对齐、额度估算、独立伴随小窗、多设备同步与 **健康自检（`v1.18.0`）** 均支持手动折叠，并持久化至 `ui_state.json`（`collapsedSections`）；统一文案规范——简短规则直接展示，长说明统一收进小问号气泡。`agy-lens report`、`agy-lens doctor` 与 `agy-lens mcp` 完整用法见 [报表导出、只读自检与按需 MCP Server](cli-reports-and-mcp.md)。
- **可选增强能力增量引导**：针对所有默认关闭的实用进阶选项（自动对齐、切号事件监听、自动切号、端到端同步，以及开启云同步后的跨设备偏好同步等），首次使用或版本新增配置时在顶栏显示轻量提示条，点开弹窗与设置页 **1:1 实时同步**，确认或跳过后不再重复打扰，后续版本仅增量展示新增项。
- **跨设备同步偏好与自定义定价（`v1.17.1`）**：默认关闭；在 **设置 → 多设备同步**（或 `agy-lens sync set --sync-prefs on`）开启后，以三态防覆盖 CRDT 同步语言、模块开关/排序、展示/观测台/额度/切号策略及单模型自定义定价（含删除墓碑与 HTTP `409` 防覆盖保护），本机环境与系统差异项保持独立，并同步修复自定义非 200k 长上下文阈值在跨设备费用统计、额度消耗与校准器中的一致折算。
- **紧凑无边框 CLI 操作栏与零黑框更新**：设置页自动对齐栏将「重新检测」与新增的「手动更新 CLI（`agy update`）」合并为右上角同款无边框图标按钮与即时提示；后台短命探针自动禁用 CLI 后台自更新以彻底消除 Windows 偶发黑框闪窗。
- **三端内置官方 CLI 登录 / 换号向导**：覆盖 **Linux / macOS / Windows**，全程通过纯标准管道驱动官方 `agy login --no-browser` PKCE S256 登录流（免伪终端模拟、支持完整回调 URL），一次性授权码仅内存透传绝不落盘，登录完成后自动触发一次额度对齐与身份收敛。

## 7. 独立「登录与切号」分组与可选本地切号模块（`v1.19.0`）

- **「多账号」与「登录与切号」清晰拆分**：将「多账号分账与时间轴」与「登录与切号」（`settings:login-switch`）拆为独立可折叠分组；macOS 与 Windows 共享统一桌面认证，面板自动呈现为统一的官方 OAuth 登录/换号入口。
- **可选独立本地切号模块（`extras/account-switcher/`）**：默认未安装、不打入 `npm pack` 与自动更新，并在增量功能引导弹窗中新增独立卡片（`local_account_switcher`，已安装时自动静默）。点击「一键启用并安装」后需在内置确认弹窗中阅读风险说明并二次确认方才落盘；卸载仅停用运行目录，完整保留本地凭据库。
- **跨平台热切默认与登录自动收录**：
  - **Linux**：默认采用 **`CLI + 桌面端` 热切**（直接更新磁盘凭据与会话标记、不中断当前会话，同时保留 `仅 CLI` 选项与默认关闭的「自动重启运行中的桌面端服务」兜底开关）；顶部状态栏同步显示 CLI 与桌面端当前登录邮箱。
  - **macOS / Windows**：默认采用统一认证热切，macOS 在 Keychain 为空时自动兼容读取 `~/.gemini/jetski-standalone-oauth-token(-unified)` 并同步更新已有 standalone 文件，Windows 兼容 `CredWrite` 目标对齐与原始/base64 凭据读取。
  - **自动收录与多账号联动**：启用切号模块后默认开启「登录 / 换号后自动收录」（可随时关闭），新登录或换号会自动收录至本地凭据库；已收录槽位按完整邮箱自动匹配多账号别名与徽点色，切号回执由 AGY Lens 原子消费并自动记入切号时间轴与触发额度对齐。
