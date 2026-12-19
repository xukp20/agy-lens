<p align="center">
  <img src="assets/logo.svg" width="88" alt="AGY Lens Logo" />
</p>

<h1 align="center">AGY Lens</h1>

<p align="center">
  <strong>Local-first, strictly read-only telemetry sidecar for Antigravity Desktop &amp; CLI.</strong><br />
  Live context breakdown, 40-turn prompt cache diagnostics, cross-session cache observatory, 7d/5h dual-window quota alignment &amp; official resets, all-time API-equivalent cost analytics, request speed, and zero-knowledge E2EE multi-device sync — built with zero npm dependencies.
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

- **Compact `7d` + `5h` Dual-Track Cards, Burn-Rate Pacing & Account Recommendations**: Tracks **Gemini** (including Argon) and **Third-Party** pools independently with embedded `7d` + `5h` progress bars, inline `5h/7d` capacity ratio, burn-rate pacing & conservative exhaustion ETA, single-truth backend multi-account selection advice (safely gated when multi-device sync is stale), rich forecast popovers (`i`), orthogonal `Model / Cache / Output` weight calibration, **Hierarchical Log-Space Fusion** (`L0`–`L3`) with attribution bars, and compact/cursor-paginated long-horizon loading (`?compact=1` + lazy Calibration Lab).
- **Metadata-Only Switch Watcher, Pure-Pipe Official Login Wizard & Opt-In Local Switcher**: Routine sync defaults to zero-PTY `agy login --status` + `agy usage --json` (`30m` default cooldown, per-pool thresholds Gemini `$3` / 3P `$0.50`, `≥ 10m` post-reset fast path, `0` model tokens; internal PTY fallback runs only on unknown `plan_tier` or legacy CLI), paired with an opt-in **metadata-only login/switch watcher** (covering Linux `-unified` tokens & 0-byte session markers, zero credential reads), **3-state desktop sync**, opt-in exact-email & unique dual-7d auto-switching with 1-click lossless undo, a pure-pipe `agy login --no-browser` sign-in/switch wizard (no PTY emulation; accepts full callback URLs), and explicit manual CLI updates (`agy update`). An optional, decoupled local switcher lives under `extras/account-switcher/` (excluded from `npm pack` & auto-updates, zero network, opt-in after explicit risk confirmation) with live hot-switching (defaulting to `CLI + Desktop` on Linux with an opt-in restart fallback) and auto-capture on sign-in.
- Deep dive: [Quota Alignment Guide](docs/quota-alignment.md) · [Quota Safety & Zero-Credential Architecture](docs/quota-safety-and-architecture.md)

### 4. All-Time Cost Calendar, Top Sessions & Request Speed

<p align="center">
  <img src="assets/screenshots/cost-calendar.png" alt="All-Time Cost Calendar, Top Sessions, and Request Speed" width="100%" />
</p>

- **All-Time 4-Horizon Calendar, Variant Pricing Inheritance & Redacted Report Export**: Pure API-equivalent cost accounting with built-in defaults, optional remote sync, local overrides, and separate-row display with inline raw model IDs & transparent inherited pricing for newly launched model variants; **`Today / Week / 30d / All-Time`** horizon strip linked across `API $ / Tokens / Turns` and the 16-week heatmap, **Top Sessions** rankings, **Workspaces** breakdown with safe `file:///` URI decoding, 30d+ SQL aggregation, minute-level custom ranges, and 1-click **JSON / Markdown / CSV** redacted report export across desktop & headless Linux servers.
- **On-Demand Request Log & Speed**: Unified 4-column KPI strip with a lightweight latest-request footer, SQL-paginated single-row feed with model/source/miss/slow filters, `TTFT`, Decode & End-to-End `TPS`, and **`Token-Weighted` | `Per-Req P50`** speed summaries.
- Deep dive: [Cost & Request Speed Guide](docs/cost-and-speed.md)

### 5. Customizable Mini Mode, Manual Theme Toggle & 127.0.0.1 Companion Pop-Out

<p align="center">
  <img src="assets/screenshots/mini-mode.png" alt="AGY Lens Mini Mode Dark and Light Themes with Customize and Companion Pop-Out" width="100%" />
</p>

- **Auto-Adaptive Mini Mode (`≤ 310px` / `≥ 320px`)**: Automatically collapses into a dense monitoring strip when squeezed to `≤ 310px` and restores full mode when widened to `≥ 320px` (both thresholds independently toggleable & persisted server-side in `ui_state.json`, alongside a 1:1 aligned 5-button top-right action bar with an always-visible 3-state **Auto / Light / Dark** theme toggle).
- **8 Toggleable High-Density Widgets**: Includes a 36px clockwise Live Context ring, a **68px stacked SVG Prompt Cache Diagnostics chart** matching Standard Prompt Cache colors (`Cache Read` / `Uncached` / `Drop` / `Cold`), equal-height `7d`/`5h` dual quota bars (`Gemini` & `3P`), and a unified **Usage Stats** card with a persistent **`Session / 5h / Today`** scope switcher (`Cache | Cuts | Reqs | Spend`, 3-token trio, and `TTFT | TPS` + complementary window).
- **127.0.0.1 Companion Pop-Out & Fast Session Switching**: Built-in loopback pop-out server (`readOnly: true` by default, sharing the active Sidecar SQLite instance with zero copy and one-click `ssh -N -L` tunnel helper), plus parallelized boot, indexed SQL CTE queries, short-TTL read caches, and clean SIGTERM auto-respawn.

### 6. Zero-Knowledge E2EE Multi-Device Sync & BYOS Backends

<p align="center">
  <img src="assets/screenshots/sync-architecture.png" alt="Zero-Knowledge Multi-Device Sync Architecture and Privacy Boundary" width="100%" />
</p>

<p align="center">
  <img src="assets/screenshots/sync-providers.png" alt="Bring Your Own Storage (BYOS) Full Cloud, Local Drive, and Self-Hosted Backends" width="100%" />
</p>

- **Zero-Knowledge E2EE, True Cross-Device Quota Parity & Wake Catch-Up**: Each device writes immutable encrypted shards exclusively under its own `machines/<id>/` prefix (`scrypt` + per-blob `HKDF-SHA256` + `AES-256-GCM` + AAD), syncing account catalogs & merge tombstones, 7d/5h quota anchors, official global resets, anonymized model/pool rollups (with custom non-200k long-context threshold parity), and opt-in cross-device user preferences & custom model pricing (`syncPreferences`, off by default, with 3-state zero-clobber merging and strict isolation for OS/machine-local settings). Uses direct-head peer checks, closed-month caching, digest-preserving heartbeats, exact journal recovery, and version-guarded deletion to cut object-storage request cost and harden crash safety; the **Quota Budget card achieves true cross-device parity across all active machines**, peer lists display per-device upload times alongside local pull time, and wall-clock scheduling catches up within **5–15 seconds** after power-off or OS sleep with smooth interval-capped retry backoff; analytics charts switch cleanly between **Local Only / All Devices / Single Device**. Prompts, titles, session IDs, workspace paths, filenames, and OAuth tokens never leave your machine.
- **Bring Your Own Storage (BYOS) & Built-In Presets**: Zero hosted server or subscription fees — natively supports **Object Storage (Cloudflare R2, AWS S3, Backblaze B2, MinIO)**, **WebDAV (Jianguoyun, InfiniCLOUD, Nextcloud / Alist)**, **Local Sync Folders (Google Drive, OneDrive, iCloud, Dropbox)**, **GitHub Private Repo (`gh` CLI zero-PAT mode or Fine-Grained PAT)**, and **Self-Hosted `agy-lens sync-hub` / CF Worker**. Every preset ships with in-panel step-by-step setup guides, 1-click "Copy for Agent", and full `agy-lens sync` CLI coverage.
- **Multi-Remote Migration, 10-Second Pairing & 3-Layer Recovery**: Pre-save multiple remotes and sync cloud profile definitions across the group; switch with **Migrate Here** by default (moves the group and surfaces a 1-click HMAC-verified follow banner on both the main page and Settings, or opt-in Auto-Follow), or **Standalone** to split an independent group. Includes **10-second `.agylens-profile` + 6-word pairing**, **cloudless SSH pull (`--from-ssh`)**, **offline `.agylens` encrypted export/import** (native save dialogs, dual file/path picker, and headless Linux inline target-path save + Copy Content), and **3-layer key-loss recovery** (`AGYRK-1` recovery key / rotation from any unlocked device / local-history-preserving cloud group reset).
- Deep dive, 3-OS live benchmarks & per-backend setup guides: [Multi-Device Sync Architecture, Comparison & Guides](docs/sync/README.md)

### 7. Settings, Stealth Multi-Account, Agent CLI & Crash-Safe Updates

<p align="center">
  <img src="assets/screenshots/settings-drawer.png" alt="Settings Drawer, Safety Boundaries, and Deployment" width="100%" />
</p>

- **Collapsible Settings, Incremental Onboarding & Stealth Multi-Account**: Every Settings group folds smoothly with persisted fold state (`ui_state.json`), and an incremental top-bar notice opens a 1:1 live-synced picker for opt-in enhancements; accounts support plan tiers (`Pro`, `Ultra 5×`, `Ultra 20×`, `Trial`, `Free`, `Custom`), unique lowercase email binding, and compact single-row inline `7d` quota bars without locking `conversationId`.
- **In-Panel Auto-Update, Diagnostics, Agent CLI & Opt-In MCP Server**: `boot.mjs` stages & smoke-tests releases with automatic rollback after startup failures; runs headless via `agy-lens serve --read-only` or SSH port forwarding, ships collapsible **Settings → Diagnostics** (`agy-lens doctor [--deep]`), redacted report export (`agy-lens report`), full `--json` CLI subcommands (`agy-lens sync` / `account` / `config`), and an opt-in zero-dependency read-only stdio **MCP server** (`agy-lens mcp`, never auto-registered in `plugin.json`).
- Deep dive: [Settings, Multi-Account & Deployment Guide](docs/settings-and-deploy.md) · [Usage Reports, Diagnostics & Opt-In MCP](docs/cli-reports-and-mcp.md)

---

## Privacy & Security Guarantee

| Aspect | AGY Lens Guarantee |
| :--- | :--- |
| **Conversation DBs** | Opened strictly with `new DatabaseSync(path, { readOnly: true })`; never writes to Antigravity source DBs. |
| **Credentials & RPC** | Core plugin performs **zero** OAuth/credential file reads and **zero** undocumented local host RPC probing. The optional local account switcher lives strictly decoupled in `extras/account-switcher/` (excluded from `npm pack` & auto-updates, zero network, zero core imports) and installs locally only after explicit user confirmation. |
| **Optional Network** | In-panel auto-update only `GET`s public GitHub Releases over strict HTTPS allowlists (`Settings → Off` for 100% offline). Pricing sync, tier-prior baseline sync (pinned raw HTTPS URL, no redirects, `< 32 KB`), and Auto Quota Alignment (`agy usage --json`) are all disabled/manual by default. |
| **Local Data Isolation** | Cache DB, settings, pricing overrides, and quota anchors live in `~/.gemini/antigravity/sidecar_data/agy-lens/lens_panel/data/`, physically isolated from plugin code. |
| **Issue Export** | `Copy Issue Markdown` strips workspace paths, filenames, and conversation titles automatically. |

### Optional Opt-In Power Features (Off by Default for Safety)

The features below involve local subprocess probing, derived-key persistence, or peer-device trust boundaries and therefore **default to OFF**. On machines that are all your own trusted personal devices, enabling them in **Settings** removes repetitive manual steps:

| Optional Feature | Default | Convenience When Enabled | Safety Boundary & Recommendation |
| :--- | :---: | :--- | :--- |
| **Metadata Login / Switch Watcher** (`authWatcher`) | Off | Triggers a single official alignment seconds after switching accounts without waiting for cooldown | Reads non-secret file metadata (`stat`) only — zero credential reads, self-trigger masking & noisy-source breaker |
| **Auto-Switch on Exact Email / Unique Dual-7d** | Off | Automatically switches active account on verified email or unique dual-7d match | 1-click lossless Undo & Adjust Time toast in header; uncertain switches still wait in confirmation queue |
| **Optional Local Account Switcher** (`extras/account-switcher/`) | Not installed (excluded from package) | One-click hot-switch across locally captured accounts (Linux defaults to `CLI + Desktop` hot-swap; unified hot-swap on macOS/Windows) with optional auto-capture on sign-in | Local-only static credential swap, zero network, zero third-party deps, standalone process boundary; requires explicit risk confirmation before local install (no guarantee of zero risk) |
| **Cross-Device Preferences & Custom Pricing Sync** (`syncPreferences`) | Off | Keeps language, module layout, quota/auto-switch policies, and custom model pricing aligned across synced machines | 3-state zero-clobber merging (explicit edits beat defaults); OS/hardware-local settings stay strictly on each machine |
| **E2EE Shared Cloud Credentials** (`shareRemoteCredentials`) | Off | Automatically syncs saved remote API keys / app passwords across your devices so backup remotes work without re-entry | Live E2EE cloud sync only (never in offline bundles or SSH); enable only when all peers are your own trusted machines |
| **Auto-Follow Group Migrations** (`autoFollowMigration`) | Off | Automatically verifies and switches to the new cloud remote on the next sync when a peer clicks **Migrate Here** | Still enforces public HTTPS SSRF checks & target `meta.json` HMAC verification; ideal for headless servers & personal devices |
| **Remember Derived Key** (`rememberMasterKey`) | Off | Skips re-entering your sync passphrase across restarts and enables background auto-sync & passwordless key rotation | Persists derived key with `0600` permissions (never plaintext passphrase); keep off on shared hosts |
| **Local Read-Only MCP Server** (`agy-lens mcp`) | Off (not in `plugin.json`) | Lets AI agents query redacted usage summaries, quota headroom/recommendations, cache health, and doctor reports over stdio | Never auto-spawned by the plugin; opens SQLite strictly read-only per call with zero network egress and `64 KiB` output cap |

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
| Quota Safety & Architecture Rationale | [docs/quota-safety-and-architecture.md](docs/quota-safety-and-architecture.md) | [docs/zh-CN/quota-safety-and-architecture.md](docs/zh-CN/quota-safety-and-architecture.md) |
| Cost, Heatmap & Request Speed | [docs/cost-and-speed.md](docs/cost-and-speed.md) | [docs/zh-CN/cost-and-speed.md](docs/zh-CN/cost-and-speed.md) |
| Multi-Device E2EE Sync, Benchmarks & Guides | [docs/sync/README.md](docs/sync/README.md) | [docs/zh-CN/sync/README.md](docs/zh-CN/sync/README.md) |
| Settings, Multi-Account & Deploy | [docs/settings-and-deploy.md](docs/settings-and-deploy.md) | [docs/zh-CN/settings-and-deploy.md](docs/zh-CN/settings-and-deploy.md) |
| Usage Reports, Diagnostics & Opt-In MCP | [docs/cli-reports-and-mcp.md](docs/cli-reports-and-mcp.md) | [docs/zh-CN/cli-reports-and-mcp.md](docs/zh-CN/cli-reports-and-mcp.md) |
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
