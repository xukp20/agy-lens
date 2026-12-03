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

# Headless CLI status summary (JSON supported)
npx agy-lens status --json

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
  ├── settings.json               (UI prefs, module order, opt-in autoQuota config)
  ├── pricing_overrides.json      (user model pricing overrides)
  ├── auto_quota_state.json       (opt-in CLI probe/sync state & backoff)
  └── update_state.json           (in-panel updater metadata & rollback backups)
```

- Plugin code and user data are physically separated; updating or reinstalling the plugin never touches your telemetry cache, account timeline, or quota anchors.
- Optional **Auto Quota Alignment** (`enabled: false` by default) defaults routine polling to `agy usage --json` (with `-p "/usage"` fallback), pairs with an on-demand Linux/macOS PTY `statusLine` identity probe and a strictly read-only passive `cli_identity.json` bridge (never auto-modifies `~/.gemini/antigravity-cli/settings.json`).

## Mini Mode, UI State Persistence & 127.0.0.1 Companion Pop-Out (`v1.15.0`)

- **Server-Side UI Preference Persistence (`ui_state.json`)**: `GET/PATCH /api/ui-state` persists global UI preferences (`viewMode`, `autoMiniEnabled`, `autoMiniBelowPx`, `miniModules`, `activeTab`, `analyticsRange`, `selectedAccountFilter`, `collapsedSections`) so reopening a squeezed side panel immediately restores your view — while **never persisting `conversationId`**, ensuring active session auto-follow across conversation switches.
- **Customizable Narrow-Screen Mini Mode**: Trigger via the header toggle, `?mode=mini`, or automatic collapse below `320px`. Supports toggling 7 compact widgets (`accountHeader`, 36px clockwise `liveContextRing`, dual `7d`/`5h` `quotaDualBars`, `recent5hHealth`, `recent5hUsage`, `recent5hSpeed`, `todaySpend`) with rich hover tooltips and inline switch-proposal alerts.
- **Loopback Companion Pop-Out Server**: Optional `127.0.0.1:<port>` HTTP server (`readOnly: true` by default, Host DNS-rebinding & Origin CSRF checks, shares the active Sidecar SQLite instance) with atomic `companion_server.json` discovery file and auto-detected remote Linux `ssh -N -L` tunnel copy helper.
- **v1.16 MCP Global Readiness**: `boot.mjs` and `updater.mjs` pre-allow `mcp_config.json` and `mcp/`, and frontend requests route through the pluggable `api_client.js` transport seam.
