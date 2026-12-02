<p align="center">
  <img src="assets/logo.svg" width="88" alt="AGY Lens Logo" />
</p>

<h1 align="center">AGY Lens</h1>

<p align="center">
  <strong>Local-first, strictly read-only telemetry sidecar for Antigravity Desktop &amp; CLI.</strong><br />
  Live context breakdown, 40-turn prompt cache diagnostics, cross-session cache observatory, 7d/5h dual-window quota alignment &amp; official resets, all-time API-equivalent cost analytics, and request speed — built with zero npm dependencies.
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Antigravity_Sidecar-2.22%2B-5b9cf6?style=flat-square" alt="Antigravity Sidecar 2.22+" />
  <img src="https://img.shields.io/badge/Node.js-24%2B_Zero_Deps-4eb88e?style=flat-square" alt="Node.js 24+ Zero Deps" />
  <img src="https://img.shields.io/badge/SQLite-Read--Only-e8a84a?style=flat-square" alt="SQLite Read-Only" />
  <img src="https://img.shields.io/badge/License-MIT-7c858e?style=flat-square" alt="MIT License" />
</p>

<p align="center">
  <img src="assets/screenshots/hero-dual-theme.png" alt="AGY Lens Dark and Light Themes" width="100%" />
</p>

---

## Why AGY Lens?

- **Focused & Native Craft**: Built specifically around the signals that matter every day — session context, prompt cache behavior, weekly quota budgets, and API cost/speed — in a clean dark/light UI that inherits Antigravity's native tokens.
- **Strictly Read-Only & Low-Risk**: Opens Antigravity conversation databases read-only, never reads OAuth credential files, and never probes undocumented internal host RPC services.
- **Zero External Runtime Dependencies**: Runs purely on Node.js 24+ built-ins (`node:sqlite`, `node:http`, vanilla JS/CSS) — no `npm install` or build step required.
- **Desktop Sidecar + Standalone SSH Web**: Works natively inside Antigravity Desktop's auxiliary pane and also runs headless via `agy-lens serve` over SSH or reverse proxy.

---

## Core Capabilities

### 1. Live Context, Prompt Cache Diagnostics & Token Flow

Inspect the active session's 7-category prompt breakdown (`System`, `Subagents`, `Skills`, `Plugins`, `Rules`, `Tools`, `Chat Messages`), auto-compact `55% / 80%` markers, a **40-turn stacked prompt-cache bar chart** with left Y-axis `avg` reference line and compact step ticks, and 4-bucket token flow (`Uncached`, `Cache Read`, `Thinking`, `Visible`).

- Deep dive: [Live Context & Cache Guide](docs/live-context.md)

### 2. Global Cache Observatory

<p align="center">
  <img src="assets/screenshots/cache-observatory.png" alt="Global Cache Observatory annotated view" width="100%" />
</p>

- **`Model × Idle-Gap` Matrix & Multi-Slice Scatter**: Starts buckets at `1m`, with a single-row 4-column KPI strip, customizable primary/sub-metrics, pinned cell details, **multi-slice log-scale scatter navigation**, time-series trends, and period comparisons.
- **Top Wasted Sessions & Sanitized Export**: Separates model switches and compaction from unexpected `0%` misses and bounce-backs, ranks **Top Wasted Sessions** with one-click session drill-down, and exports anonymized `Copy Issue Markdown`.
- Deep dive: [Cache Observatory Guide](docs/cache-observatory.md)

### 3. Quota Alignment (`7d` + `5h`), Official Resets & Calibration

<p align="center">
  <img src="assets/screenshots/quota-budget.png" alt="Quota Alignment and Cycle Budget annotated view" width="100%" />
</p>

- **Compact `7d` + `5h` Dual-Track Cards & Coupling**: Tracks **Gemini** (including Argon) and **Third-Party** pools independently with embedded `7d` + `5h` progress bars, rich forecast popovers (`i`), automatic `P_5h / P_7d` ratio coupling (plus manual override and unit-aligned bottleneck detection), and orthogonal `M / C / O` weight calibration.
- **Opt-In Auto Quota Alignment & Official Global Resets**: Optionally invokes official local `agy -p "/usage" --output-format json` (`0` model tokens, `0` empty DBs; defaults to syncing `5h + 7d` behind a strict 3-condition AND gate). Also supports logging **Official Global Resets** (now or retroactive, with first-turn-triggered rollover and lossless undo) plus a multi-account MRU overview with headroom recommendations.
- Deep dive: [Quota Alignment Guide](docs/quota-alignment.md)

### 4. All-Time Cost Calendar, Top Sessions & Request Speed

<p align="center">
  <img src="assets/screenshots/cost-calendar.png" alt="All-Time Cost Calendar, Top Sessions, and Request Speed" width="100%" />
</p>

- **All-Time 4-Horizon Calendar & Top Sessions**: Pure API-equivalent cost accounting with built-in defaults, optional remote sync, local overrides, a **`Today / Week / 30d / All-Time`** horizon strip linked across `API $ / Tokens / Turns` and the 16-week heatmap, **Top Sessions** rankings (sortable by cost, turns, tokens, or cache %) with one-click session pinning, and minute-level custom time ranges.
- **On-Demand Request Log & Speed**: Unified 4-column KPI strip with a lightweight latest-request footer, SQL-paginated single-row feed with model/source/miss/slow filters, `TTFT`, Decode & End-to-End `TPS`, and **`Token-Weighted` | `Per-Req P50`** speed summaries.
- Deep dive: [Cost & Request Speed Guide](docs/cost-and-speed.md)

### 5. Settings, Stealth Multi-Account & Crash-Safe Updates

<p align="center">
  <img src="assets/screenshots/settings-drawer.png" alt="Settings Drawer, Safety Boundaries, and Deployment" width="100%" />
</p>

- **Zero-Clutter Multi-Account with Inline `7d` Bars**: Hidden in single-account mode; adding a 2nd account unlocks purely local switch timelines (`All` / `CLI` / `Desktop`), impact previews, aligned **mini `7d` quota bars & reset timestamps** right beside every account row in Settings, and strict per-account quota isolation.
- **In-Panel Auto-Update & Standalone Web**: `boot.mjs` stages & smoke-tests releases with automatic rollback after startup failures; also runs headless via `agy-lens serve --read-only` or SSH port forwarding.
- Deep dive: [Settings, Multi-Account & Deployment Guide](docs/settings-and-deploy.md)

---

## Privacy & Security Guarantee

| Aspect | AGY Lens Guarantee |
| :--- | :--- |
| **Conversation DBs** | Opened strictly with `new DatabaseSync(path, { readOnly: true })`; never writes to Antigravity source DBs. |
| **Credentials & RPC** | **Zero** OAuth/credential file reads, **zero** undocumented local host RPC probing. |
| **Optional Network** | In-panel auto-update only `GET`s public GitHub Releases over strict HTTPS allowlists (`Settings → Off` for 100% offline). Pricing sync and Auto Quota Alignment (`agy -p "/usage"`) are both disabled by default. |
| **Local Data Isolation** | Cache DB, settings, pricing overrides, and quota anchors live in `~/.gemini/antigravity/sidecar_data/agy-lens/lens_panel/data/`, physically isolated from plugin code. |
| **Issue Export** | `Copy Issue Markdown` strips workspace paths, filenames, and conversation titles automatically. |

---

## Quick Start & Installation

### Option A: Antigravity Desktop Plugin (Recommended)

```bash
git clone https://github.com/xukp20/agy-lens.git ~/.gemini/config/plugins/agy-lens
agy plugin validate --strict ~/.gemini/config/plugins/agy-lens
```

Then enable **AGY Lens** in Antigravity Desktop → Plugins Manager and open the auxiliary side pane.

### Option B: Standalone Web Dashboard / Headless SSH (Node.js 24+)

```bash
# Loopback web dashboard (http://127.0.0.1:4318)
npx agy-lens serve

# Strictly read-only mode (blocks all mutating routes with HTTP 403)
npx agy-lens serve --read-only

# Headless CLI status summary
npx agy-lens status --json
```

See [Settings, Multi-Account & Deployment Guide](docs/settings-and-deploy.md) for release archives, reverse-proxy subpath auth, and local data layout.

---

## Documentation Index

| Topic | English | 简体中文 |
| :--- | :--- | :--- |
| Live Context, Cache & Token Flow | [docs/live-context.md](docs/live-context.md) | [docs/zh-CN/live-context.md](docs/zh-CN/live-context.md) |
| Global Cache Observatory | [docs/cache-observatory.md](docs/cache-observatory.md) | [docs/zh-CN/cache-observatory.md](docs/zh-CN/cache-observatory.md) |
| Quota Alignment & Calibration | [docs/quota-alignment.md](docs/quota-alignment.md) | [docs/zh-CN/quota-alignment.md](docs/zh-CN/quota-alignment.md) |
| Cost, Heatmap & Request Speed | [docs/cost-and-speed.md](docs/cost-and-speed.md) | [docs/zh-CN/cost-and-speed.md](docs/zh-CN/cost-and-speed.md) |
| Settings, Multi-Account & Deploy | [docs/settings-and-deploy.md](docs/settings-and-deploy.md) | [docs/zh-CN/settings-and-deploy.md](docs/zh-CN/settings-and-deploy.md) |
| Contributing & Feedback | [CONTRIBUTING.md](CONTRIBUTING.md) | [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md) |

---

## Feedback, Contributing & Acknowledgements

- **Issues & Feature Requests**: Open a [GitHub Issue](https://github.com/xukp20/agy-lens/issues/new/choose) for bugs, model pricing updates, or new capabilities.
- **Contributing**: See [CONTRIBUTING.md](CONTRIBUTING.md) for local tests (`node --test scripts/test_*.mjs`) and design principles.
- **Community**: Shared with and supported by the [LINUX DO](https://linux.do/) developer community.
- **Inspiration**: Grateful to [`ahmetdotsh/agy-context`](https://github.com/ahmetdotsh/agy-context), [`ahmetdotsh/agy-usage`](https://github.com/ahmetdotsh/agy-usage), [`steipete/CodexBar`](https://github.com/steipete/CodexBar), `cc-switch`, `ccusage`, and the community discussions in [`antigravity-cli#1533`](https://github.com/google-antigravity/antigravity-cli/issues/1533).

<p align="center">
  Released under the <a href="LICENSE">MIT License</a>.
</p>
