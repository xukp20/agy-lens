<p align="center">
  <img src="assets/logo.svg" width="88" alt="AGY Lens Logo" />
</p>

<h1 align="center">AGY Lens</h1>

<p align="center">
  <strong>本地优先、严格只读的 Antigravity Desktop &amp; CLI 遥测观察面板（Sidecar 插件）。</strong><br />
  聚焦实时上下文构成、40 轮 Prompt Cache 诊断、跨会话缓存观测台、7d/5h 双窗口额度对齐与官方重置、全历史 API 等价成本统计与请求测速，零外部运行时依赖。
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

- **紧凑 `7d` + `5h` 双轨卡片与分层智能融合**：**Gemini**（含 Argon）与 **Third-Party** 各自同卡展示 `7d` 主轨与 `5h` 副轨进度条、`i` 详情预测气泡与 `M / C / O` 三因子校准；支持可选开启 **折叠方差分层对数空间融合引擎**，按需融合当前周期实测（`L0`）、时间衰减的同账号近期历史（`L1`）、无回环单向 `7d ↔ 5h` 边际协同、默认关闭的同档位跨账号池化（`L2`）以及可本地编辑与只读同步的档位弱先验（`L3`），并展示近似来源权重分解条。
- **自适应只读自动对齐与三步智能切号**：常规背景同步默认升级为官方 `agy usage --json`（`0` 模型消耗、干净退出、双条件 1970 空闲重置哨兵，旧版自动回退 `-p "/usage"`），按需触发 **Linux/macOS 临时 PTY `statusLine` 身份探针** 与严格只读被动桥接（`cli_identity.json`，绝不自动改写用户 `settings.json`）；内置 **三步切号状态机**（`IDLE_UNCERTAIN` 免疫官方全局重置、本地时钟 `5h/7d` 首轮反推且回溯封顶 30 分钟、A 级仅写 CLI 且支持无损撤销与桌面端一键同步、B/C 级单例提案确认队列）。
- 详细说明：[额度对齐与周期校准说明](docs/zh-CN/quota-alignment.md)

### 4. 全历史累计日历、Top Sessions 与请求测速

<p align="center">
  <img src="assets/screenshots/zh-CN/cost-calendar.png" alt="全历史累计日历、Top Sessions 与请求速度总览" width="100%" />
</p>

- **全历史 4 格累计日历与会话榜**：纯官方 API 等价成本折算（内置离线单价表，支持可选远程同步与本地覆写），使用日历新增 **`今日 / 本周 / 近 30 天 / 累计`** 4 格快捷汇总并与 `等价 $ / Tokens / 轮次` 及 16 周热力图全联动；新增 **Top Sessions 排行榜**（按花费 / 轮次 / Tokens / Cache% 排序，一键钉住下钻）与分钟级自定义时间范围。
- **按需请求日志与速度统计**：与全局缓存统一的 1 排 4 列无边框 KPI 瓦片 + 底部轻量最新请求行，SQL 分页单行流水支持模型/来源/未命中/慢请求筛选、`TTFT`、纯生成 & 端到端 `TPS` 及 **`Token 加权` | `逐条 P50`** 速度汇总。
- 详细说明：[成本、热力图与请求速度说明](docs/zh-CN/cost-and-speed.md)

### 5. 设置、多账号迷你额度条与防变砖更新

<p align="center">
  <img src="assets/screenshots/zh-CN/settings-drawer.png" alt="设置抽屉、多账号与部署说明图" width="100%" />
</p>

- **多账号档位、自定义极简监控条与独立伴随小窗**：账号支持档位标记（`Pro`、`Ultra 5×`、`Ultra 20×`、`Trial`、`Free`、`Custom`）、规范化邮箱绑定与新建自动预填；新增服务端 UI 视图偏好持久化（`ui_state.json`，绝不锁死 `conversationId` 始终跟随宿主切会话）；窄栏（`< 320px`）或 `?mode=mini` 自动折叠为可自由勾选组件的 **极简监控条**（36px 顺时针上下文圆环、`7d`/`5h` 双轨独立余量与倒计时、近 5h 缓存/用量/速度胶囊），并内置可选的 `127.0.0.1` **独立伴随小窗服务**与远程 Linux `ssh -N -L` 隧道一键复制。
- **面板内自动更新与独立部署**：`boot.mjs` 冷启动预下载与烟雾测试，启动异常自动回滚；同时支持 `agy-lens serve --read-only` 与 SSH 端口转发独立访问。
- 详细说明：[设置、多账号与部署说明](docs/zh-CN/settings-and-deploy.md)

---

## 隐私与安全边界

| 维度 | AGY Lens 承诺 |
| :--- | :--- |
| **源数据库访问** | 严格使用 `new DatabaseSync(path, { readOnly: true })` 只读打开，绝不写入 Antigravity 源会话库。 |
| **凭据与内部接口** | **零** OAuth/凭据文件读取，**零**未公开本地宿主 RPC 探测。 |
| **可选联网行为** | 面板内自动更新仅通过严格 HTTPS 白名单 `GET` 公开 GitHub Releases（可在设置中关闭实现 100% 离线）；远程定价同步、档位基线先验同步（固定 raw HTTPS 白名单、禁重定向、`< 32 KB`）与自动额度对齐（`agy usage --json`）均默认关闭/按需触发。 |
| **本地数据隔离** | 索引库、配置、定价覆写与额度锚点均存在 `~/.gemini/antigravity/sidecar_data/agy-lens/lens_panel/data/`，与插件代码目录物理隔离。 |
| **Issue 导出脱敏** | `复制脱敏 Issue 报告` 自动剥离工作区路径、文件名与会话标题。 |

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
| 成本、热力图与请求速度 | [docs/zh-CN/cost-and-speed.md](docs/zh-CN/cost-and-speed.md) | [docs/cost-and-speed.md](docs/cost-and-speed.md) |
| 设置、多账号与部署 | [docs/zh-CN/settings-and-deploy.md](docs/zh-CN/settings-and-deploy.md) | [docs/settings-and-deploy.md](docs/settings-and-deploy.md) |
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
