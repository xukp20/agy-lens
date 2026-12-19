# Settings, Multi-Account, Auto-Update & Deployment

**English** | [简体中文](zh-CN/settings-and-deploy.md) · [← Back to README](../README.md)

This guide covers **Strictly Local Multi-Account Attribution**, **In-Panel Auto-Update**, **Standalone Web / SSH Deployment**, and **Local Data Architecture**.

<p align="center">
  <img src="../assets/screenshots/settings-drawer.png" alt="Settings Drawer, Safety Boundaries, and Deployment" width="100%" />
</p>

---

## 1. Strictly Local Manual Multi-Account (Zero-Clutter Stealth Mode)

AGY Lens never reads OAuth tokens or host logs to guess accounts.

- **Zero Extra UI for Single-Account Users**: No account filter or switch controls appear while only the default account exists.
- **Timeline Attribution**: Adding a 2nd account in **Settings → Accounts & Switch Timeline** unlocks the header account filter and Quick Switch popover:
  - Scope switches to `All`, `CLI only`, or `Desktop only`.
  - Backfill historical switch timestamps with **Preview Impact** before saving.
  - Override individual conversations or start a switch from a conversation's first turn directly on the Live Context card.
- **At-a-Glance Headroom & Inline `7d` Bars**: In `All Accounts` view, the Quota card renders a compact MRU multi-account overview with headroom recommendations; inside **Settings → Accounts**, every account row displays an aligned **mini `7d` progress bar + reset timestamp** (or `Reset` when idle) alongside compact icon buttons for Edit, Archive/Restore, and Merge.
- **Strict Isolation**: Analytics, `5h`/`7d` quota cycles, anchor calibrations, official global resets, and Cache Observatory boundary guards are strictly isolated per account and preserved across index rebuilds.

## 2. In-Panel Auto-Update & Crash-Safe Rollback

- **3 Policies (`Auto` | `Notify` | `Off`)**: Defaults to `Auto`—checks public GitHub Releases every 6h while active, downloads & smoke-tests (`AGY_LENS_SMOKE=1`) in an isolated subprocess, and applies cleanly on next cold start, after 10 minutes idle, or on explicit click. Set to `Off` for 100% offline operation.
- **Maintainer `manual-only` Tag**: Placing `<!-- agy-lens:manual-only -->` in a GitHub Release body skips auto-staging and header badges while keeping manual installation available in Settings.
- **Crash-Safe `boot.mjs`**: Applies staged files before `main.mjs` loads so frontend and backend stay version-locked; automatically rolls back to the previous backup after two consecutive startup failures, with a manual **Rollback** button in Settings.

## 3. Standalone Web Server & Headless SSH / CLI Mode

AGY Lens runs without Antigravity Desktop using Node.js 24+ built-ins only:

```bash
# Start local loopback web dashboard (default http://127.0.0.1:4318)
npx agy-lens serve

# Strictly read-only mode (blocks all mutating APIs with HTTP 403)
npx agy-lens serve --read-only

# Headless CLI status, redacted reports, diagnostics & opt-in MCP server
npx agy-lens status --json
npx agy-lens report --range 7d --format md
npx agy-lens doctor --deep --json
npx agy-lens mcp

# Multi-device sync & account management Agent CLI (full --json output)
npx agy-lens sync status --json
npx agy-lens sync now --json
npx agy-lens account list --json

# Reverse-proxy subpath deployment with token auth
npx agy-lens serve --base-path /lens --trust-proxy --token "$AGY_LENS_TOKEN"
```

Security defaults:
- Binds strictly to `127.0.0.1` unless overridden; guards against DNS rebinding and CWE-22 path traversal.
- Allows SSH port forwarding (`ssh -L 4318:127.0.0.1:4318 user@remote-host`) cleanly out of the box.

## 4. Local Architecture & Data Flow

```text
Antigravity Local Sources (Strictly Read-Only)
  ├── ~/.gemini/antigravity/conversations/*.pb / *.db      (Desktop)
  └── ~/.gemini/antigravity-cli/conversations/*.db         (CLI)
                         │
                         ▼  WAL-aware incremental mtime/size indexer
Local AGY Lens Data Dir (~/.gemini/antigravity/sidecar_data/agy-lens/lens_panel/data/)
  ├── telemetry_cache.db          (turns, accounts, switch intervals, quota_anchors)
  ├── settings.json               (module order, quota fusion, opt-in autoQuota config)
  ├── ui_state.json               (server-side UI prefs: viewMode, themeMode, miniModules, thresholds)
  ├── companion_server.json       (active 127.0.0.1 Companion Pop-out port discovery file)
  ├── pricing_overrides.json      (user model pricing overrides)
  ├── prefs_sync_state.json       (opt-in cross-device preference/pricing CRDT sync state)
  ├── auto_quota_state.json       (opt-in CLI probe/sync state & backoff)
  └── update_state.json           (in-panel updater metadata & rollback backups)
```

- Plugin code and user data are physically separated; updating or reinstalling the plugin never touches your telemetry cache, account timeline, or quota anchors.
- Optional **Auto Quota Alignment** (`enabled: false` by default) defaults routine polling to zero-PTY `agy login --status` + `agy usage --json` (retaining the isolated temporary-dir PTY probe strictly as an internal fallback for unknown `plan_tier` or legacy CLI builds) alongside the strictly read-only passive `cli_identity.json` bridge (never auto-modifies `~/.gemini/antigravity-cli/settings.json`).

## 5. Mini Mode, Manual Theme Toggle, UI Persistence & 127.0.0.1 Companion Pop-Out (`v1.15.0`)

<p align="center">
  <img src="../assets/screenshots/mini-mode.png" alt="AGY Lens Mini Mode Dark and Light Themes with Customize and Companion Pop-Out" width="100%" />
</p>

- **Server-Side UI Preference Persistence (`ui_state.json`)**: `GET/PATCH /api/ui-state` persists global UI preferences (`viewMode`, `themeMode`, `autoMiniEnabled`, `autoMiniBelowPx`, `autoExpandEnabled`, `autoExpandAbovePx`, `miniModules`, `miniStatsScope`, `activeTab`, `analyticsRange`, `selectedAccountFilter`, `collapsedSections`) so reopening a squeezed side panel restores your view immediately — while **never persisting `conversationId`**, ensuring active session auto-follow across conversation switches.
- **Bi-Directional Auto-Adaptive Mini Mode (`≤ 310px` / `≥ 320px`)**: Trigger manually via the header toggle, `?mode=mini`, or let it auto-collapse at `≤ 310px` and auto-restore at `≥ 320px` (both thresholds independently toggleable inside **Customize Mini Mode**). Shares an exact 1:1 aligned 5-button top-right action bar with Standard Mode (`[Theme] [Mini/Expand] [Pop-out] [Refresh] [Settings/Customize]`), including an always-visible 3-state **Auto / Light / Dark** theme toggle.
- **8 Toggleable High-Density Widgets**:
  - `accountHeader`, 36px clockwise `liveContextRing`, **68px stacked SVG `cacheChart`** matching Standard Prompt Cache colors (`Cache Read` / `Uncached` / `Drop` / `Cold`) with compact `max` and average hit %, equal-height color-coded `7d`/`5h` `quotaDualBars` (`Gemini` & `3P`), and a unified **Usage Stats** card (`recent5hHealth`, `recent5hUsage`, `recent5hSpeed`, `todaySpend`) featuring a persistent **`Session / 5h / Today`** scope switcher (`Cache | Cuts | Reqs | Spend`, 3-token trio, and `TTFT | TPS` + complementary window).
- **Loopback Companion Pop-Out Server**: Optional `127.0.0.1:<port>` HTTP server (`readOnly: true` by default, Host DNS-rebinding & Origin CSRF checks, shares the active Sidecar SQLite instance with zero data copy) with atomic `companion_server.json` discovery and auto-detected remote Linux `ssh -N -L` tunnel copy helper.
- **Fast Session Switching & Clean Auto-Respawn**: Uses parallel frontend boot, indexed SQL CTE session listing, short-TTL read caches invalidated on writes/index updates, and proper `SIGTERM` re-raise after graceful SQLite flush so Antigravity's supervisor auto-respawns the sidecar cleanly.
- **v1.16 MCP Global Readiness**: `boot.mjs` and `updater.mjs` pre-allow `mcp_config.json` and `mcp/`, and frontend requests route through the pluggable `api_client.js` transport seam.

## 6. Collapsible Settings, Incremental Onboarding & Built-In CLI Wizard (`v1.17.0`–`v1.17.1`)

- **Persisted Collapsible Settings Groups**: Language, Modules, Data Sources, Multi-Account, Auto Quota, Quota Estimation, Companion Pop-Out, Multi-Device Sync, and **Diagnostics (`v1.18.0`)** can each be folded/expanded with state persisted in `ui_state.json` (`collapsedSections`). Short rules stay inline while detailed notes live cleanly inside `?` tooltips. See [Usage Reports, Diagnostics & Opt-In MCP](cli-reports-and-mcp.md) for `agy-lens report`, `agy-lens doctor`, and `agy-lens mcp`.
- **Incremental Opt-In Onboarding Bar**: First-time users (and existing users after a release introduces new opt-in capabilities) see a non-intrusive top notice bar; clicking it opens a 1:1 live-synced picker covering opt-in enhancements (Auto Alignment, Metadata Switch Watcher, Auto-Switch, E2EE Sync, and Cross-Device Preferences Sync when cloud sync is enabled). Once reviewed or skipped, it stays hidden until future versions add new items.
- **Opt-In Cross-Device Preferences & Pricing Sync (`v1.17.1`)**: Off by default; once enabled in **Settings → Multi-Device Sync** (or `agy-lens sync set --sync-prefs on`), syncs user-level preferences (language, module visibility/order, display/observatory/quota/auto-switch policies) and custom model pricing overrides (with durable deletion tombstones and HTTP `409` stale-draft protection) via 3-state zero-clobber CRDT merging while keeping OS/hardware-local settings strictly isolated, and aligns custom non-200k long-context thresholds across devices in cost analytics, quota spend, and the calibrator.
- **Borderless CLI Icon Bar & Zero-Flash Windows Updates**: Re-detect (`↻`) and explicit manual CLI update (`↑`, running `agy update`) adopt the compact borderless top-right header icon style with instant tooltips; ephemeral background probes disable CLI self-updates (`AGY_CLI_DISABLE_AUTO_UPDATE=true`) to eliminate intermittent Windows console flashes.
- **Cross-Platform Pure-Pipe Official Login / Switch Wizard**: Built-in official `agy login --no-browser` PKCE S256 flow across **Linux, macOS, and Windows** over plain stdin/stdout pipes (no PTY emulation; accepts full callback URLs) — one-time codes pass strictly in-memory without touching disk, followed immediately by an automatic quota alignment.

## 7. Dedicated "Login & Switch" Section & Optional Local Account Switcher (`v1.19.0`)

- **Clean Split Between Multi-Account & Login/Switch**: Separates multi-account attribution from the collapsible **Settings → Login & Switch** (`settings:login-switch`) section; on macOS and Windows where CLI and Desktop share unified auth, the wizard presents a unified official OAuth sign-in/switch flow.
- **Opt-In Standalone Local Account Switcher (`extras/account-switcher/`)**: Excluded from `npm pack` and auto-updates, zero outbound network, and surfaced via a dedicated jump card (`local_account_switcher`) in the Incremental Feature Onboarding modal (auto-suppressed when already installed). One-click local install requires explicit confirmation in a built-in risk-notice modal; uninstall disables the runtime while preserving the local vault.
- **Live Hot-Switch Default & Auto-Capture**:
  - **Linux**: Defaults to **`CLI + Desktop` hot-switch** (writes credentials and session markers live without interrupting active sessions, with `CLI only` and an off-by-default "Auto-restart running Desktop server" fallback toggle); the status bar surfaces both CLI and Desktop active emails.
  - **macOS / Windows**: Uses unified hot-switch by default; macOS falls back cleanly to `~/.gemini/jetski-standalone-oauth-token(-unified)` when Keychain is empty and syncs existing standalone files, while Windows aligns `CredWrite` usernames and accepts both `go-keyring-base64:` and raw UTF-8 credential payloads.
  - **Auto-Capture & Ledger Integration**: Once enabled, **Auto-capture on sign-in / switch** defaults to ON (toggleable anytime). Vault slots display full unmasked emails matched against multi-account names & dot colors, and switch receipts are atomically consumed by AGY Lens to update the switch timeline and trigger quota alignment.
