# 报表导出、只读自检与按需 MCP Server（`v1.18.0`）

[English](../cli-reports-and-mcp.md) | **简体中文** · [← 返回 README](../../README.zh-CN.md)

本文介绍 `v1.18.0` 新增的三项严格只读、本地优先的能力：**脱敏用量报告导出**（`agy-lens report` 与面板一键导出）、**本地缓存与同步自检**（`agy-lens doctor` 与设置页诊断面板），以及**按需接入的本地只读 MCP Server**（`agy-lens mcp`）。

---

## 1. 脱敏用量报告导出（`agy-lens report` 与面板导出）

支持直接从 **成本分析** 顶部「导出」按钮或终端 CLI 导出 **JSON**、**Markdown** 或 **CSV** 格式的结构化用量与 API 等价费用报表。

### CLI 常用命令

```bash
# 默认：近 7 天按模型汇总，输出脱敏 JSON 到标准输出
npx agy-lens report

# 导出近 30 天按日期与模型分组的 Markdown 报告到文件
npx agy-lens report --range 30d --format md --group-by day,model --out usage-30d.md

# 自定义日期区间，汇总全部同步设备并导出 CSV
npx agy-lens report --range custom --from 2026-12-01 --to 2026-12-12 \
  --device-scope all_devices --format csv --out usage.csv

# 按指定账号筛选（可选 --no-redact 保留安全账号名与目录名）
npx agy-lens report --account "Pro" --no-redact --format md
```

### 参数说明

| 参数 | 取值 / 默认值 | 说明 |
| :--- | :--- | :--- |
| `--format` / `--json` | `json`（默认）、`md`、`csv` | `--json` 等价于 `--format json`。 |
| `--range` | `today`、`5h`、`7d`（默认）、`30d`、`90d`、`all`、`custom` | 使用 `custom` 时配合 `--from` / `--to`（本地日期或毫秒时间戳）。 |
| `--group-by` | `day`、`model`、`pool`、`accountAlias`、`workspaceAlias`、`source`、`pricingSource` | 英文逗号分隔，默认按 `model` 分组。 |
| `--device-scope` | `local_only`、`all_devices`、`peer:<id>` | 指定 `--workspace <path>` 时需为 `local_only`。 |
| `--account` | 账号 ID、名称或 `all` | 仅统计单个本地账号。 |
| `--no-redact` | 默认关闭 | 显示安全账号名与工作区末级目录名（而非 `Account #N` / `Workspace #N`）；仍绝不输出邮箱、完整路径、对话正文或任何凭据。 |
| `--out <path>` | 默认输出到标准输出 | 直接将报告写入指定文件路径。 |

### 脱敏边界与跨平台面板导出

- **默认严格脱敏**：报表仅输出聚合后的 Token 与费用指标（`turns`、`uncachedIn`、`cacheRead`、`cacheCreate`、`totalOut`、`thinkingOut`、`visibleOut`、`longContextTurns`、`unpricedTurns`、`estimatedUsd`、`cacheSavedUsd`）及定价表 SHA-256 指纹（`pricingFingerprint`）。对话正文、会话标题、完整本地路径、邮箱与同步/OAuth 凭据永不进入报表。
- **三端桌面与无头 Linux Server 导出（`POST /api/report/export`）**：在 **成本分析** 点击「导出」会弹出跟随滚动的导出浮窗，复用 AGY Lens 跨平台导出管线：
  - **Windows / macOS / Linux 桌面端**：自动落盘到 `<dataDir>/exports/`，支持呼出系统原生另存为对话框（`SaveFileDialog` / `osascript` / `zenity`）或直接在资源管理器 / Finder / 文件管理器中定位选中文件。
  - **无头 Linux Server / 远程 SSH**：确定性写入 `<dataDir>/exports/`，并提供一键**复制文件路径**、内联**另存到指定路径**与浏览器下载兜底（规避受限 WebView 无法弹出系统保存框的问题）。
  - **严格只读模式（`--read-only`）**：自动切换为零写盘模式，仅提供复制/下载而不向 `<dataDir>/exports/` 写文件。

---

## 2. 只读健康自检（`agy-lens doctor` 与设置页诊断面板）

在不修改任何本地文件或数据库的前提下，快速检查 SQLite 缓存健康度、索引覆盖率、WAL 占用、未定价轮次比例与多设备同步新鲜度。

### CLI 常用命令

```bash
# 输出紧凑终端自检摘要
npx agy-lens doctor

# 附加执行 SQLite PRAGMA quick_check 深度检查
npx agy-lens doctor --deep

# 输出结构化 JSON 供脚本或 Agent 消费
npx agy-lens doctor --deep --json
```

### 检查范围

- **缓存与存储健康**：检查 `telemetry_cache.db` 可读性、DB 与 WAL 体积（WAL `≥ 64 MiB` 触发 `wal_large` 提醒）、页数与空闲页、同步备份体积，以及可选的 `PRAGMA quick_check`（`--deep`，仅返回 `ok` / `failed` 结论，不泄露任何库内原文）。
- **索引覆盖与定价完整度**：汇报核心表行数（`turns`、`indexed_files`、`quota_anchors`、`quota_global_resets`、`accounts`、`account_switches`）、Desktop / CLI 数据源就绪状态、不可读/缺失源文件提示与未定价轮次占比（`unpriced_turns`）。
- **多设备同步状态**：输出脱敏后的设备健康摘要（`Peer #1`、`Peer #2`…），标记同步滞后（`sync_stale`）、历史分叉（`sync_fork`）与远端列表不完整（`sync_listing_incomplete`）。
- **面板内一键自检**：在 **设置 → 健康自检（Diagnostics）** 可折叠分组中随时触发常规自检或深度 `quick_check`（`GET /api/doctor` / `?deep=1`）。

---

## 3. 按需接入的本地只读 MCP Server（`agy-lens mcp`）

AGY Lens 内置零外部依赖的 `stdio` **Model Context Protocol（MCP）Server**（支持 `2025-03-26` 与 `2024-11-05` 协议版本），方便 AI Agent 以结构化方式查询你的用量统计、多账号额度余量、缓存命中率与缓存健康状态。

### 零自动注册与安全边界

- **绝不写入 `plugin.json` 自动拉起**：`plugin.json` 中 `mcpServers` 刻意保持为空；安装或升级 AGY Lens 不会在后台偷偷启动任何 MCP 进程，仅在你主动在客户端配置时才按需运行。
- **按次严格只读**：每次 Tool 调用独立以只读模式（`immutable=1` 或 `mode=ro&readonly_shm=1`）打开 `telemetry_cache.db` 并在返回后立即关闭——不启动 Web 看板、不启动同步运行时、零外网请求、零本地写入。
- **全量脱敏与响应限幅**：所有返回均使用本地临时别名（`Account #1`、`Workspace #1`、`Peer #1`），单次响应硬上限 `64 KiB`（输入帧上限 `256 KiB`），绝不返回对话正文、邮箱、真实路径或凭据。

### 提供的 4 个只读 Tools

| Tool 名称 | 功能说明 | 主要参数 |
| :--- | :--- | :--- |
| `get_usage_summary` | 返回脱敏后的聚合用量与 API 等价费用统计 | `range`、`from`、`to`、`groupBy`、`deviceScope`、`format`（`json` \| `markdown`）、`limit`（≤ 64） |
| `get_quota_status` | 返回脱敏账号列表、`5h`/`7d` 额度窗口、消耗速率 ETA 与后端选号建议 | `limit`（≤ 24） |
| `get_cache_observatory` | 返回按模型与闲置间隔聚合的 Prompt Cache 命中率与浪费统计（默认 `7d`） | `range`、`limit`（≤ 16） |
| `get_doctor_report` | 返回脱敏后的本地缓存、索引、存储与同步自检报告 | `deep`（布尔值，是否运行 `PRAGMA quick_check`） |

### 客户端配置示例

在你的 MCP 客户端（Antigravity、Claude Desktop、Codex、Cursor 等）配置中手动添加：

```json
{
  "mcpServers": {
    "agy-lens": {
      "command": "node",
      "args": [
        "/path/to/agy-lens/bin/agy-lens.mjs",
        "mcp"
      ]
    }
  }
}
```

若已全局安装 `agy-lens`，也可直接填写 `"command": "agy-lens", "args": ["mcp"]`（如需自定义数据目录，在 `args` 中追加 `"--data-dir", "/custom/data/dir"`）。
