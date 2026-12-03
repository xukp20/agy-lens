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

- **Compact `7d` + `5h` Dual-Track Cards & Hierarchical Smart Fusion**: Tracks **Gemini** (including Argon) and **Third-Party** pools independently with embedded `7d` + `5h` progress bars, inline `5h/7d` capacity ratio, rich forecast popovers (`i`), orthogonal `Model / Cache / Output` weight calibration, and **Hierarchical Log-Space Fusion** (enabled by default) combining single-cycle measurements (`L0`), time-decayed same-account history (`L1`), one-way `7d ↔ 5h` marginal linking, opt-in same-tier cross-account pooling (`L2`, off by default), and editable/syncable tier benchmark weak priors (`L3`) with approximate source attribution bars.
- **Adaptive Read-Only Auto Quota & Smart Switch Detection**: Defaults background polling to official `agy usage --json` (`0` model tokens, clean exit, dual-condition 1970 idle-reset guard, `-p "/usage"` fallback), pairs with an **on-demand Linux/macOS PTY `statusLine` identity & quota probe** (capturing email + 4 quota buckets reliably to auto-bind accounts) + strictly read-only passive bridge (`cli_identity.json`, never mutates user `settings.json`), and drives a **3-step account switch detector** (`IDLE_UNCERTAIN` global-reset immunity, local-clock `5h/7d` first-turn inference with 30m cap, CLI-only A-level auto-apply with lossless undo, and B/C confirmation proposals).
- Deep dive: [Quota Alignment Guide](docs/quota-alignment.md)

### 4. All-Time Cost Calendar, Top Sessions & Request Speed

<p align="center">
  <img src="assets/screenshots/cost-calendar.png" alt="All-Time Cost Calendar, Top Sessions, and Request Speed" width="100%" />
</p>

- **All-Time 4-Horizon Calendar & Top Sessions**: Pure API-equivalent cost accounting with built-in defaults, optional remote sync, local overrides, a **`Today / Week / 30d / All-Time`** horizon strip linked across `API $ / Tokens / Turns` and the 16-week heatmap, **Top Sessions** rankings (sortable by cost, turns, tokens, or cache %) with one-click session pinning, and minute-level custom time ranges.
- **On-Demand Request Log & Speed**: Unified 4-column KPI strip with a lightweight latest-request footer, SQL-paginated single-row feed with model/source/miss/slow filters, `TTFT`, Decode & End-to-End `TPS`, and **`Token-Weighted` | `Per-Req P50`** speed summaries.
- Deep dive: [Cost & Request Speed Guide](docs/cost-and-speed.md)

### 5. Customizable Mini Mode, Manual Theme Toggle & 127.0.0.1 Companion Pop-Out

<p align="center">
  <img src="assets/screenshots/mini-mode.png" alt="AGY Lens Mini Mode Dark and Light Themes with Customize and Companion Pop-Out" width="100%" />
</p>

- **Auto-Adaptive Mini Mode (`< 300px` / `≥ 320px`)**: Automatically collapses into a dense monitoring strip when squeezed below `300px` and restores full mode when widened to `≥ 320px` (both thresholds independently toggleable & persisted server-side in `ui_state.json`, alongside a 1:1 aligned 5-button top-right action bar with an always-visible 3-state **Auto / Light / Dark** theme toggle).
- **8 Toggleable High-Density Widgets**: Includes a 36px clockwise Live Context ring, a **68px stacked SVG Prompt Cache Diagnostics chart** matching Standard Prompt Cache colors (`Cache Read` / `Uncached` / `Drop` / `Cold`), equal-height `7d`/`5h` dual quota bars (`Gemini` & `3P`), and a unified **Usage Stats** card with a persistent **`Session / 5h / Today`** scope switcher (`Cache | Cuts | Reqs | Spend`, 3-token trio, and `TTFT | TPS` + complementary window).
- **127.0.0.1 Companion Pop-Out & Fast Session Switching**: Built-in loopback pop-out server (`readOnly: true` by default, sharing the active Sidecar SQLite instance with zero copy and one-click `ssh -N -L` tunnel helper), plus parallelized boot, indexed SQL CTE queries, short-TTL read caches, and clean SIGTERM auto-respawn.

### 6. Settings, Stealth Multi-Account & Crash-Safe Updates

<p align="center">
  <img src="assets/screenshots/settings-drawer.png" alt="Settings Drawer, Safety Boundaries, and Deployment" width="100%" />
</p>

- **Multi-Account Tiers & Zero-Clutter Attribution**: Accounts support plan tiers (`Pro`, `Ultra 5×`, `Ultra 20×`, `Trial`, `Free`, `Custom`), unique lowercase email binding, auto-prefill on creation, and compact single-row inline `7d` quota bars in Settings. Server-side UI preference persistence (`ui_state.json`) restores view preferences without locking `conversationId`.
- **In-Panel Auto-Update & Standalone Web**: `boot.mjs` stages & smoke-tests releases with automatic rollback after startup failures; also runs headless via `agy-lens serve --read-only` or SSH port forwarding.
- Deep dive: [Settings, Multi-Account & Deployment Guide](docs/settings-and-deploy.md)

---

## Privacy & Security Guarantee

| Aspect | AGY Lens Guarantee |
| :--- | :--- |
| **Conversation DBs** | Opened strictly with `new DatabaseSync(path, { readOnly: true })`; never writes to Antigravity source DBs. |
| **Credentials & RPC** | **Zero** OAuth/credential file reads, **zero** undocumented local host RPC probing. |
| **Optional Network** | In-panel auto-update only `GET`s public GitHub Releases over strict HTTPS allowlists (`Settings → Off` for 100% offline). Pricing sync, tier-prior baseline sync (pinned raw HTTPS URL, no redirects, `< 32 KB`), and Auto Quota Alignment (`agy usage --json`) are all disabled/manual by default. |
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
