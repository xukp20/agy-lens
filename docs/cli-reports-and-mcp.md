# Usage Reports, Read-Only Diagnostics & Opt-In MCP Server (`v1.18.0`)

**English** | [简体中文](zh-CN/cli-reports-and-mcp.md) · [← Back to README](../README.md)

This guide covers three local-first, strictly read-only interfaces introduced in `v1.18.0`: redacted **Usage Reports** (`agy-lens report` & UI export), **Cache & Sync Diagnostics** (`agy-lens doctor` & Settings Diagnostics), and the **Opt-In Stdio MCP Server** (`agy-lens mcp`).

---

## 1. Redacted Usage Reports (`agy-lens report` & Panel Export)

Export structured usage and API-equivalent cost breakdowns as **JSON**, **Markdown**, or **CSV** directly from the Cost Analysis header (**Export**) or the CLI.

### CLI Usage

```bash
# Default: last 7d grouped by model, JSON to stdout (redacted)
npx agy-lens report

# Export a 30-day Markdown summary grouped by day and model to a file
npx agy-lens report --range 30d --format md --group-by day,model --out usage-30d.md

# Custom date range, CSV export across all synced devices
npx agy-lens report --range custom --from 2026-12-01 --to 2026-12-12 \
  --device-scope all_devices --format csv --out usage.csv

# Filter by account (or include safe non-PII labels)
npx agy-lens report --account "Pro" --no-redact --format md
```

### Supported Options

| Flag | Values / Default | Notes |
| :--- | :--- | :--- |
| `--format` / `--json` | `json` (default), `md`, `csv` | `--json` is an alias for `--format json`. |
| `--range` | `today`, `5h`, `7d` (default), `30d`, `90d`, `all`, `custom` | Use `--from` / `--to` (local dates or Unix ms) with `custom`. |
| `--group-by` | `day`, `model`, `pool`, `accountAlias`, `workspaceAlias`, `source`, `pricingSource` | Comma-separated list; defaults to `model`. |
| `--device-scope` | `local_only`, `all_devices`, `peer:<id>` | `--workspace <path>` requires `local_only`. |
| `--account` | Account ID, name, or `all` | Filters usage to a single local account. |
| `--no-redact` | Off by default | Uses safe account names and workspace basenames instead of `Account #N` / `Workspace #N`. Never exports emails, full directory paths, prompts, or credentials. |
| `--out <path>` | stdout by default | Writes the rendered report directly to `<path>`. |

### Redaction & Cross-Platform Panel Export

- **Safe by Default**: Reports operate strictly on aggregated token and cost metrics (`turns`, `uncachedIn`, `cacheRead`, `cacheCreate`, `totalOut`, `thinkingOut`, `visibleOut`, `longContextTurns`, `unpricedTurns`, `estimatedUsd`, `cacheSavedUsd`) plus a SHA-256 `pricingFingerprint`. Prompts, conversation titles, full file paths, emails, and OAuth/sync secrets never enter the report pipeline.
- **Desktop & Headless Linux Server Export (`POST /api/report/export`)**: Clicking **Export** in **Cost Analysis** opens a scroll-following popover that reuses AGY Lens's cross-platform export workflow:
  - **Windows / macOS / Linux Desktop**: Saves cleanly into `<dataDir>/exports/`, opens the native Save-As dialog (`SaveFileDialog` / `osascript` / `zenity`), or reveals the saved file in Explorer / Finder / file manager.
  - **Headless Linux Server / SSH**: Saves deterministically to `<dataDir>/exports/` with 1-click **Copy Path**, inline **Save to Target Path**, and browser download fallback (even inside restricted WebViews).
  - **Strictly Read-Only Mode (`--read-only`)**: Automatically falls back to zero-disk-write copy/download actions without writing to `<dataDir>/exports/`.

---

## 2. Read-Only Diagnostics (`agy-lens doctor` & Settings Panel)

Inspect local SQLite cache health, index coverage, WAL footprint, unpriced model ratio, and multi-device sync freshness without mutating any file or database.

### CLI Usage

```bash
# Compact terminal summary
npx agy-lens doctor

# Include SQLite PRAGMA quick_check
npx agy-lens doctor --deep

# Structured JSON output for scripts / agents
npx agy-lens doctor --deep --json
```

### What `doctor` Checks

- **Cache & Storage Health**: Verifies `telemetry_cache.db` readability, DB/WAL byte sizes (`wal_large` warning at `≥ 64 MiB`), page/freelist stats, sync backup footprint, and optional `PRAGMA quick_check` (`--deep`, returning only an `ok` / `failed` verdict so no raw cache content leaks).
- **Index Readiness & Coverage**: Reports row counts (`turns`, `indexed_files`, `quota_anchors`, `quota_global_resets`, `accounts`, `account_switches`), Desktop & CLI readiness flags, unreadable/missing source files, and unpriced turn ratio (`unpriced_turns`).
- **Sync Freshness**: Summarizes redacted peer health (`Peer #1`, `Peer #2`, ...), stale peer warnings (`sync_stale`), fork alerts (`sync_fork`), and incomplete object listings (`sync_listing_incomplete`).
- **In-Panel Access**: Open **Settings → Diagnostics** (collapsible section, `GET /api/doctor` / `?deep=1`) to run normal or deep checks with one click.

---

## 3. Opt-In Read-Only MCP Server (`agy-lens mcp`)

AGY Lens ships a zero-dependency **Model Context Protocol (MCP)** server over `stdio` (supporting protocol versions `2025-03-26` and `2024-11-05`) so AI agents can inspect usage, quota headroom, cache efficiency, and local cache health programmatically.

### Zero Auto-Registration & Security Boundary

- **Not Registered in `plugin.json`**: `plugin.json` intentionally declares `mcpServers: {}`. Installing or updating AGY Lens **never** spawns an MCP server automatically.
- **Strictly Read-Only & Per-Call Scoped**: Each tool call opens `telemetry_cache.db` read-only (`immutable=1` or `mode=ro&readonly_shm=1`) and closes immediately afterward — no dashboard HTTP server, no sync runtime, no network egress, and no writes.
- **Redacted & Bounded Output**: All responses use report-local aliases (`Account #1`, `Workspace #1`, `Peer #1`), enforce a `64 KiB` response cap and `256 KiB` input frame cap, and never expose prompts, emails, file paths, or credentials.

### Exposed Read-Only Tools

| Tool | Description | Key Parameters |
| :--- | :--- | :--- |
| `get_usage_summary` | Aggregated usage & API-equivalent USD estimates with redacted aliases | `range`, `from`, `to`, `groupBy`, `deviceScope`, `format` (`json` \| `markdown`), `limit` (≤ 64) |
| `get_quota_status` | Per-account aliases, `5h`/`7d` windows, pacing ETA & backend pool recommendation | `limit` (≤ 24) |
| `get_cache_observatory` | Local Prompt Cache hit rates & waste by model and idle gap (default `7d`) | `range`, `limit` (≤ 16) |
| `get_doctor_report` | Redacted cache, index, storage, and sync diagnostics | `deep` (`boolean`, runs `PRAGMA quick_check`) |

### Client Configuration Example

Add the following entry to your MCP client configuration (Antigravity, Claude Desktop, Codex, Cursor, etc.):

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

If AGY Lens is installed globally or via `npx`, you can also use `"command": "agy-lens", "args": ["mcp"]` (optionally passing `"--data-dir", "/custom/data/dir"`).
