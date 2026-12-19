<p align="center">
  <img src="assets/logo.svg" width="88" alt="AGY Lens Logo" />
</p>

<h1 align="center">AGY Lens</h1>

<p align="center">
  <strong>本地优先、严格只读的 Antigravity Desktop &amp; CLI 遥测观察面板（Sidecar 插件）。</strong><br />
  聚焦实时上下文构成、40 轮 Prompt Cache 诊断、跨会话缓存观测台、7d/5h 双窗口额度对齐与官方重置、全历史 API 等价成本统计与请求测速、以及零知识多设备端到端加密同步，零外部运行时依赖。
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Antigravity_Sidecar-2.22%2B-5b9cf6?style=flat-square" alt="Antigravity Sidecar 2.22+" />
  <img src="https://img.shields.io/badge/Node.js-24%2B_%E9%9B%B6%E4%BE%9D%E8%B5%96-4eb88e?style=flat-square" alt="Node.js 24+ 零依赖" />
  <img src="https://img.shields.io/badge/SQLite-%E4%B8%A5%E6%A0%BC%E5%8F%AA%E8%AF%BB-e8a84a?style=flat-square" alt="SQLite 严格只读" />
  <img src="https://img.shields.io/badge/License-MIT-7c858e?style=flat-square" alt="MIT License" />
</p>

<p align="center">
  <img src="assets/screenshots/zh-CN/hero-dual-theme.png" alt="AGY Lens 暗色与亮色双主题界面" width="100%" />
</p>

---

## 为什么做 AGY Lens？

- **原生质感、聚焦核心**：不堆砌杂项功能，围绕日常真正关心的上下文构成、缓存命中、周额度预算与成本速度做深，深浅主题自动同步 Antigravity 宿主配色。
- **本地只读、尽量安全**：对话数据库始终以只读方式打开，绝不读取 OAuth 凭据文件，绝不探测未公开的宿主内部 RPC 接口。
- **零外部运行时依赖**：仅依赖 Node.js 24+ 原生能力（`node:sqlite`、`node:http`、原生 JS/CSS），无需 `npm install` 或构建步骤。
- **桌面侧栏 + 独立 SSH 网页**：既可作为 Antigravity Desktop 原生侧栏运行，也能在无桌面远程服务器上通过 `agy-lens serve` 独立查看。

---

## 核心能力一览

### 1. 实时上下文、Prompt Cache 诊断与 Token 流向

拆解当前会话的 7 类上下文构成（`System`、`Subagents`、`Skills`、`Plugins`、`Rules`、`Tools`、`Chat Messages`），展示 `55% / 80%` 自动压缩标线、**近 40 轮 Prompt Cache 堆叠柱图**（含左侧 Y 轴 `avg` 均线与紧凑步号刻度）、累计缓存节省，以及 4 桶 Token 流向（`未缓存`、`缓存读`、`思考`、`输出`）。

- 详细说明：[实时上下文与缓存说明](docs/zh-CN/live-context.md)

### 2. 全局缓存观测台

<p align="center">
  <img src="assets/screenshots/zh-CN/cache-observatory.png" alt="全局缓存观测台分解说明图" width="100%" />
</p>

- **`Model × Idle-Gap` 矩阵与多切片散点图**：闲置分桶从 `1m` 起步，顶部 1 排 4 列紧凑 KPI，支持自由搭配主/副指标、点击固定单元格详情、**对数散点图多时段切片翻页**、时段趋势与区间对比。
- **缓存浪费榜与脱敏导出**：自动区分换模/压缩边界截断与意外 `0%` 未命中及瞬态回弹，新增 **Top Wasted Sessions 缓存浪费榜**一键直达会话，并支持一键复制脱敏 Issue Markdown。
- 详细说明：[全局缓存观测台说明](docs/zh-CN/cache-observatory.md)

### 3. 额度对齐（`7d` + `5h` 双轨）、官方重置与校准

<p align="center">
  <img src="assets/screenshots/zh-CN/quota-budget.png" alt="额度对齐与周期校准分解说明图" width="100%" />
</p>

- **紧凑 `7d` + `5h` 双轨卡片、速率预测与多账号选号建议**：**Gemini**（含 Argon）与 **Third-Party** 各自同卡展示 `7d` 主轨与 `5h` 副轨进度条、行内 `5h/7d` 容量比、**消耗速率与保守触底预测（Pacing / Runway）**、后端统一的多账号选号建议（多机滞后时保守静默）、`i` 详情预测气泡、`模型 / 缓存 / 输出` 三因子权重校准、**折叠方差分层对数空间融合引擎（`L0`–`L3`）**，以及面向长周期积累的精简接口（`?compact=1`）、游标分页与校准详情懒加载。
- **纯元数据自动切号监听、纯管道官方登录向导与可选独立本地切号**：常规同步默认走零 PTY 的官方 `agy login --status` + `agy usage --json`（默认 `30m` 冷却、按池消费门槛 Gemini `$3` / 第三方 `$0.50`、跨重置首轮 `≥ 10m` 提前对齐、`0` 模型消耗；仅未知套餐档位或旧版 CLI 时内部按需回退 PTY），支持默认关闭的**纯元数据登录/切号事件监听**（覆盖 Linux `-unified` 与 0 字节会话标记，绝不读凭证）、**三态桌面联动**、邮箱/双 7d 唯一命中自动切号与一键无损撤销；内置基于纯标准管道 `agy login --no-browser` 的跨平台官方登录/换号向导（免伪终端模拟，支持直接粘贴完整回调 URL）与无边框手动更新 CLI 按钮；另在仓库 `extras/account-switcher/` 提供**默认未安装、不打入主包、零联网**的独立可选本地切号模块，经风险二次确认后可一键本机启用，支持跨平台热切（Linux 默认 `CLI + 桌面端` 热切并保留重启兜底）与登录/换号自动收录。
- 详细说明：[额度对齐与周期校准说明](docs/zh-CN/quota-alignment.md) · [额度监控方案对比与零凭证安全边界](docs/zh-CN/quota-safety-and-architecture.md)

### 4. 全历史累计日历、Top Sessions 与请求测速

<p align="center">
  <img src="assets/screenshots/zh-CN/cost-calendar.png" alt="全历史累计日历、Top Sessions 与请求速度总览" width="100%" />
</p>

- **全历史 4 格累计日历、新模型变体继承定价与一键脱敏报表导出**：纯官方 API 等价成本折算（内置离线单价表、可选远程同步、本地覆写，以及未收录新模型变体独立展示原始 ID、自动继承父模型单价并透明提示）；使用日历提供 **`今日 / 本周 / 近 30 天 / 累计`** 4 格快捷汇总并与 `等价 $ / Tokens / 轮次` 及 16 周热力图全联动；内置 **Top Sessions 排行榜**、**按工作区分布**（安全解码 `file:///` 路径）、30 天以上 SQL 聚合加速、分钟级自定义时间范围，以及支持桌面端与无头 Linux Server 的 **JSON / Markdown / CSV** 脱敏账单导出。
- **按需请求日志与速度统计**：与全局缓存统一的 1 排 4 列无边框 KPI 瓦片 + 底部轻量最新请求行，SQL 分页单行流水支持模型/来源/未命中/慢请求筛选、`TTFT`、纯生成 & 端到端 `TPS` 及 **`Token 加权` | `逐条 P50`** 速度汇总。
- 详细说明：[成本、热力图与请求速度说明](docs/zh-CN/cost-and-speed.md)

### 5. 自定义极简模式、独立主题切换与 127.0.0.1 伴随小窗

<p align="center">
  <img src="assets/screenshots/zh-CN/mini-mode.png" alt="AGY Lens 暗色与亮色极简模式及组件自定义与独立伴随小窗" width="100%" />
</p>

- **双向自适应极简模式（`≤ 310px` / `≥ 320px`）**：侧栏宽度压缩至 `≤ 310px` 时自动折叠为高密度极简监控条，拉宽至 `≥ 320px` 时自动恢复完整模式（两项阈值均可独立开关并在服务端 `ui_state.json` 持久化）；极简与完整模式右上角 5 枚快捷按钮 1:1 严格对齐，内置常驻 **自动 / 亮色 / 暗色** 三态手动主题切换。
- **8 项可自由勾选的高密度组件**：包含 36px 顺时针实时上下文圆环、与完整版 Prompt Cache 配色一致的 **68px SVG 堆叠缓存诊断柱状图**（缓存读/未缓存/回落/冷启动 + `max` 与均值）、等高颜色区分的 `Gemini` / `第三方` 双轨 `7d`/`5h` 额度条，以及支持 **`会话 / 5h / 今日`** 持久切换的统一 **用量统计** 卡片（`缓存 | 截断 | 请求 | 花费`、三色 Token 条与 `TTFT | TPS` + 互补时段汇总）。
- **127.0.0.1 独立伴随小窗与极速切会话**：内置仅监听本机回环的伴随小窗服务（默认只读、零数据复制共享 Sidecar SQLite 实例、远程 Linux 一键复制 `ssh -N -L` 隧道命令）；同步完成并行启动、SQL CTE 索引加速、短 TTL 读缓存与 SIGTERM 无缝自动拉起优化。

### 6. 多设备端到端加密同步与自带存储（BYOS）

<p align="center">
  <img src="assets/screenshots/zh-CN/sync-architecture.png" alt="多设备零知识同步全景架构与隐私边界" width="100%" />
</p>

<p align="center">
  <img src="assets/screenshots/zh-CN/sync-providers.png" alt="自带存储（BYOS）全栈云端、本地网盘与自建同步后端生态" width="100%" />
</p>

- **零知识端到端加密、跨端额度真对齐与低成本对象存储同步**：每台设备仅向专属 `machines/<id>/` 前缀写入不可变加密分片（`scrypt` + 分片级 `HKDF-SHA256` + `AES-256-GCM` + AAD），同步账号目录与合并墓碑、7d/5h 额度锚点、官方全局重置、按模型/池聚合的匿名用量（含自定义非 200k 长上下文阈值跨端精准折算），并按需同步跨设备偏好设置与自定义模型单价（`syncPreferences`，默认关闭，三态防覆盖合并且严格隔离本机环境项）；常规同步默认直连已知远端设备清单，配合已封存月份缓存、未变心跳保活、精确推送日志恢复与带版本校验的防误删顺序大幅降低 R2 等对象存储请求开销；**额度预算卡自动跨设备合并校准且与三端保持一致**，设备列表区分各机上传时间与本机拉取时间，支持关机开机/休眠唤醒 **5–15 秒墙钟自动补同步**与封顶平滑退避重试，分析图表支持顶部 **仅本机 / 全部设备 / 单台设备** 自由切换。对话正文、会话标题与 ID、代码路径和 OAuth 凭据永不离开本机。
- **自带存储（BYOS）与丰富后端预设**：零中心服务器、零订阅费，原生支持 **对象存储（Cloudflare R2、AWS S3、Backblaze B2、MinIO）**、**WebDAV（坚果云、InfiniCLOUD、Nextcloud / Alist）**、**本地同步盘（Google Drive、OneDrive、iCloud、Dropbox）**、**GitHub 私有仓库（支持本机 `gh` CLI 免填 PAT 或细粒度 PAT）**、**自建 `agy-lens sync-hub` / CF Worker**，所有预设均内置面板分步教程、一键复制给 Agent 辅助配置与全功能 `agy-lens sync` CLI。
- **多远端搬家、10 秒配对与 3 层密钥容错**：支持预存多个远端并同步组内共享云端配置清单；切换时默认 **「迁移至此」**（全组搬家并在主页面与设置同步展示一键校验跟随横幅，亦支持按需开启自动跟随），**「独立启用」** 可拆分独立同步组；提供 **10 秒 `.agylens-profile` + 6 词码配对**、**无云端 SSH 直拉（`--from-ssh`）**、**离线 `.agylens` 加密导入导出**（支持文件弹窗、直贴路径及无头 Linux 路径另存与内容复制），以及 **3 层防呆密钥恢复**（`AGYRK-1` 恢复密钥 / 已解锁设备免旧口令轮换 / 保历史云端重置）。
- 详细说明、三端实网测速对比与各后端独立配置教程：[多设备同步架构、选型与实测对比](docs/zh-CN/sync/README.md)

### 7. 设置、多账号迷你额度条、Agent CLI 与防变砖更新

<p align="center">
  <img src="assets/screenshots/zh-CN/settings-drawer.png" alt="设置抽屉、多账号与部署说明图" width="100%" />
</p>

- **可折叠设置页、增量能力引导与多账号静默分账**：设置页各分组支持手动折叠并持久化偏好，顶栏提供与设置页 1:1 联动的**可选增强能力增量引导**；账号支持档位标记（`Pro`、`Ultra 5×`、`Ultra 20×`、`Trial`、`Free`、`Custom`）、规范化邮箱绑定与设置页单行内联迷你 `7d` 进度条；服务端 UI 视图偏好持久化（`ui_state.json`）毫秒还原偏好且绝不锁死 `conversationId`。
- **面板内自动更新、健康自检、Agent CLI 与按需 MCP Server**：`boot.mjs` 冷启动预下载与烟雾测试，启动异常自动回滚；支持 `agy-lens serve --read-only` 与 SSH 端口转发独立访问，内置折叠式 **设置 → 健康自检**（`agy-lens doctor [--deep]`）、脱敏报告导出（`agy-lens report`）、完整 `--json` CLI（`agy-lens sync` / `account` / `config`），以及按需手动接入的零依赖只读 stdio **MCP Server**（`agy-lens mcp`，绝不写入 `plugin.json` 自动拉起）。
- 详细说明：[设置、多账号与部署说明](docs/zh-CN/settings-and-deploy.md) · [报表导出、只读自检与按需 MCP Server](docs/zh-CN/cli-reports-and-mcp.md)

---

## 隐私与安全边界

| 维度 | AGY Lens 承诺 |
| :--- | :--- |
| **源数据库访问** | 严格使用 `new DatabaseSync(path, { readOnly: true })` 只读打开，绝不写入 Antigravity 源会话库。 |
| **凭据与内部接口** | 主插件本体**零** OAuth/凭据文件读取、**零**未公开本地宿主 RPC 探测；可选本地切号模块独立存放于 `extras/account-switcher/`（不进入 `npm pack` 与自动更新、零联网、零主插件代码引用），仅在用户二次确认风险后本机独立安装。 |
| **可选联网行为** | 面板内自动更新仅通过严格 HTTPS 白名单 `GET` 公开 GitHub Releases（可在设置中关闭实现 100% 离线）；远程定价同步、档位基线先验同步（固定 raw HTTPS 白名单、禁重定向、`< 32 KB`）与自动额度对齐（`agy usage --json`）均默认关闭/按需触发。 |
| **本地数据隔离** | 索引库、配置、定价覆写与额度锚点均存在 `~/.gemini/antigravity/sidecar_data/agy-lens/lens_panel/data/`，与插件代码目录物理隔离。 |
| **Issue 导出脱敏** | `复制脱敏 Issue 报告` 自动剥离工作区路径、文件名与会话标题。 |

### 默认关闭的可选增强能力（按需开启）

以下能力因涉及本地子进程交互、本机派生密钥缓存或同组设备间的信任边界，**出厂均默认关闭**；若全部设备均为本人信任的自有主机，可在 **设置** 中按需开启以获得更高自动化体验：

| 可选能力 | 默认状态 | 开启后的便利 | 安全边界与建议 |
| :--- | :---: | :--- | :--- |
| **登录 / 切号事件自动监听**（`authWatcher`） | 关闭 | 切号几秒内自动触发一次官方对齐，无需等待冷却或手动同步 | 仅读取非敏感文件元数据时间戳，零凭证接触，内置自触发屏蔽与噪点熔断 |
| **邮箱匹配 / 双 7d 唯一匹配自动切号** | 关闭 | 识别到已绑定邮箱或双 7d 唯一命中时自动切换当前账号 | 顶栏提供一键无损撤销与改时间；不确定的新号或冲突仍进待确认队列 |
| **可选本地切号模块**（`extras/account-switcher/`） | 未安装（不随主包分发） | 在已收录多账号间一键热切（Linux 默认 `CLI + 桌面端` 热切、macOS / Windows 统一认证热切），并支持登录/换号后自动收录 | 纯本地静态换凭据、零联网、零外部依赖，运行在主进程外独立目录；需二次确认风险说明后方才安装（仍无法保证完全零风险） |
| **跨设备同步偏好与自定义定价**（`syncPreferences`） | 关闭 | 多台机器自动保持界面语言、模块开关与排序、额度/切号策略和自定义模型单价一致 | 三态防覆盖合并（手动改动优先于旧默认值），桌面联动、CLI 路径、监听开关与伴随小窗等本机项保持隔离 |
| **同时加密同步云端凭据**（`shareRemoteCredentials`） | 关闭 | 多台设备自动共享已配置备用云端的 API Key / 应用密码，免重复填写 | 仅在活云端 E2EE 分片中传输，不入离线包与 SSH；仅限全自有可信设备开启 |
| **发现同组迁移时自动跟随**（`autoFollowMigration`） | 关闭 | 某台设备「迁移至此」后，其余设备下次同步自动校验并切往新云端，免逐台手动确认 | 切换前强制公网 HTTPS 防 SSRF 与目标 `meta.json` HMAC 校验；适合无头服务器与全自有设备 |
| **本机记住派生密钥**（`rememberMasterKey`） | 关闭 | 重启后免重复输入同步口令，支持后台自动同步与免旧口令轮换 | 本地文件 `0600` 权限存储派生密钥（不存明文口令），公共/共享主机请保持关闭 |
| **本地只读 MCP Server**（`agy-lens mcp`） | 关闭（不写入 `plugin.json`） | 允许 AI Agent 通过 stdio 查询脱敏用量、多账号额度建议、缓存健康与自检报告 | 插件永不自动拉起；按次只读打开 SQLite、零外网请求、单次响应上限 `64 KiB` |

---

## 快速安装与运行

### 方式一：作为 Antigravity Desktop 插件（推荐）

```bash
git clone https://github.com/xukp20/agy-lens.git ~/.gemini/config/plugins/agy-lens
agy plugin validate --strict ~/.gemini/config/plugins/agy-lens
```

随后在 Antigravity Desktop → Plugins Manager 中启用 **AGY Lens** 并打开侧边栏即可。

### 方式二：独立 Web 面板 / 远程 SSH 模式（Node.js 24+）

```bash
# 启动本地回环 Web 面板（默认 http://127.0.0.1:4318）
npx agy-lens serve

# 严格只读模式（所有写接口返回 HTTP 403）
npx agy-lens serve --read-only

# 无界面 CLI 汇总状态
npx agy-lens status --json
```

压缩包安装、反向代理子路径鉴权与本地目录结构请见 [设置、多账号与部署说明](docs/zh-CN/settings-and-deploy.md)。

---

## 详细文档导航

| 主题 | 简体中文 | English |
| :--- | :--- | :--- |
| 实时上下文、缓存与 Token 流向 | [docs/zh-CN/live-context.md](docs/zh-CN/live-context.md) | [docs/live-context.md](docs/live-context.md) |
| 全局缓存观测台 | [docs/zh-CN/cache-observatory.md](docs/zh-CN/cache-observatory.md) | [docs/cache-observatory.md](docs/cache-observatory.md) |
| 额度对齐与周期校准 | [docs/zh-CN/quota-alignment.md](docs/zh-CN/quota-alignment.md) | [docs/quota-alignment.md](docs/quota-alignment.md) |
| 额度监控方案对比与安全边界 | [docs/zh-CN/quota-safety-and-architecture.md](docs/zh-CN/quota-safety-and-architecture.md) | [docs/quota-safety-and-architecture.md](docs/quota-safety-and-architecture.md) |
| 成本、热力图与请求速度 | [docs/zh-CN/cost-and-speed.md](docs/zh-CN/cost-and-speed.md) | [docs/cost-and-speed.md](docs/cost-and-speed.md) |
| 多设备 E2EE 同步、实测对比与后端教程 | [docs/zh-CN/sync/README.md](docs/zh-CN/sync/README.md) | [docs/sync/README.md](docs/sync/README.md) |
| 设置、多账号与部署 | [docs/zh-CN/settings-and-deploy.md](docs/zh-CN/settings-and-deploy.md) | [docs/settings-and-deploy.md](docs/settings-and-deploy.md) |
| 报表导出、只读自检与按需 MCP | [docs/zh-CN/cli-reports-and-mcp.md](docs/zh-CN/cli-reports-and-mcp.md) | [docs/cli-reports-and-mcp.md](docs/cli-reports-and-mcp.md) |
| 参与贡献与反馈 | [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md) | [CONTRIBUTING.md](CONTRIBUTING.md) |

---

## 反馈、贡献与致谢

- **提交 Bug 或功能建议**：欢迎前往 [GitHub Issues](https://github.com/xukp20/agy-lens/issues/new/choose) 反馈问题或提出希望扩展的能力。
- **参与贡献**：请查看 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md) 了解本地单测命令（`node --test scripts/test_*.mjs`）与设计原则。
- **社区交流与认可**：感谢 [LINUX DO](https://linux.do/) 社区的交流与反馈，本项目已于社区 `#开源推广` 板块同步分享。
- **灵感与致谢**：感谢 [`ahmetdotsh/agy-context`](https://github.com/ahmetdotsh/agy-context)、[`ahmetdotsh/agy-usage`](https://github.com/ahmetdotsh/agy-usage)、[`steipete/CodexBar`](https://github.com/steipete/CodexBar)、`cc-switch`、`ccusage` 以及 [`antigravity-cli#1533`](https://github.com/google-antigravity/antigravity-cli/issues/1533) 中的社区讨论。

<p align="center">
  基于 <a href="LICENSE">MIT License</a> 开源发布。
</p>
