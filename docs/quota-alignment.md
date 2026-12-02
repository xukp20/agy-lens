# Quota Alignment & Cycle Budget Calibration (Module #7)

**English** | [简体中文](zh-CN/quota-alignment.md) · [← Back to README](../README.md)

AGY Lens tracks independent **`7d` weekly** and **`5h` short-window** quota cycles for **Gemini** (including Argon) and **Third-Party** (Claude & GPT) pools, combining local API-equivalent spend with remaining-quota anchors to estimate implied cycle budgets, cross-window ratios, and consumption pace.

<p align="center">
  <img src="../assets/screenshots/quota-budget.png" alt="Quota Alignment and Cycle Calibration annotated overview" width="100%" />
</p>

---

## 1. Compact `7d` + `5h` Dual-Track Cards & Cross-Window Coupling

- **Unified Dual-Track Layout**: Each pool card embeds the primary `7d` progress bar and secondary `5h` rail with reset-only timestamps, pace ticks, and post-anchor drift hatching. Click the `i` icon on any pool card to pin a full forecast popover (estimated depletion / reset headroom, anchor freshness, and coupling summary).
- **Pricing-Free `P_5h / P_7d` Ratio & Bottleneck Detection**: Automatically pairs same-cycle `5h` and `7d` anchor readings (via order-preserving matching preferring same-batch CLI snapshots) to derive the `5h`-to-`7d` capacity ratio, or lets you set a manual override. Projects `5h` equivalent USD budgets from `7d` weights and converts both windows into a shared unit to report the true limiting window (`5h` vs `7d`).
- **One-Click Cycle Filtering**: Every active or historical cycle row includes a quick filter button that scopes the global analytics dashboard to that exact minute-level cycle window.

## 2. Opt-In Auto Quota Alignment (Default OFF)

Available in **Settings → Auto Quota Alignment**, disabled by default until explicitly enabled.

- **Official Local CLI Only**: Runs `agy -p "/usage" --output-format json` via safe `execFile` (no shell interpolation, `windowsHide: true`, `cwd: os.tmpdir()`). Verified to consume `0` model tokens, create `0` conversation databases, never read OAuth credential files, and never probe undocumented local RPC endpoints.
- **Strict `num_turns === 0` Safety Guard & Multi-Layer Parser**: Rejects any response that executes a model turn; parses official JSON schemas (`groups[].buckets[]`, flat `buckets`, keyed `quota` map) with tabular/TUI text fallback.
- **Strict 3-Condition AND Activity Gate**: Background sync triggers only when **all three** conditions hold (all configurable inside the collapsed **Sync Options & CLI Path** section):
  1. Cooldown elapsed (default `>= 2h`)
  2. New turns since last anchor/sync (default `>= 20`)
  3. New API-equivalent spend since last anchor/sync (default `>= $3.00`)
  - Zero calls while idle; exponential backoff on transient failures; automatically pauses within `±5m` of a multi-account switch point.
- **Cross-Platform Support**: Automatically resolves `agy` across macOS, Linux, and Windows (`PATH` + `.exe/.cmd/.bat` + OS fallback directories for minimal Desktop GUI environments), retries once without `ALL_PROXY` when HTTP + SOCKS proxies conflict, and shows OS-specific install & login instructions when the CLI is missing.
- **Manual Compatibility & Precision Protection**:
  - Defaults to recording both **`7d` and `5h`** windows (configurable; persisted `include5h: false` preferences are preserved across upgrades).
  - Tags automatic records with an `Auto` badge (`anchor_source = 'auto_agy_cli'`) and never overwrites or deletes manual anchors.
  - Protects `0.01%`-precision cycles from being degraded by coarse (`0.1%` / `1.0%`) fallback readings, deduplicates unchanged reads, skips unstarted `100%` idle readings after a reset, and prioritizes manual explicit reset timestamps at equal precision.

## 3. Official Global Resets & First-Turn-Triggered Rollover

- **Official Global Resets**: Located at the bottom of **Settings → Auto Quota Alignment** (usable even when Auto Sync is OFF). Record an official all-account quota reset for **now** or a **retroactive timestamp** across `Gemini`, `Third-Party`, or `All` pools—and undo/delete it losslessly at any time without corrupting historical calibration.
- **First-Turn-Triggered Timer**: Matches real platform rollover behavior for both natural cycle expirations and official global resets—accounts stay full (`100%`, displayed as `Reset`) with no countdown until their first post-reset turn starts the new window.

## 4. Two-Pass Cycle Segmentation & `M / C / O` Calibration Lab

- **Dynamic Reset Inheritance**: Persists only explicit `reset_at` timestamps and derives cycle inheritance dynamically at read time; editing or clearing any anchor's reset time recomputes cycles immediately with zero stale copies.
- **Jitter Tolerance & Early-Reset Splitting**: Uses precision-interval intersection so coarse countdown jitter (`e.g. 6d 23h`) merges cleanly into one cycle, while official early resets (`<= W/2`) split cleanly into disjoint cycles without false `Reset conflict` warnings.
- **Rollover & Single-Anchor Bootstrap**: Expired cycles archive automatically while preserving the previous cycle's reference estimate; a single new-cycle snapshot can produce a conservative `100%` start bootstrap estimate (open upper CI bound) before switching smoothly to differential calibration.
- **Orthogonal 3-Factor Calibration (`M / C / O`)**: Shares default `1.00×` base models with `pricing_defaults.json`, decouples **Model (`M`)**, **Cache-Read (`C`)**, and **Output (`O`)** multipliers across all 8 subsets via profile-grid Huber-WLS, LOOCV, and `VIF < 10`, and renders 95% confidence intervals plus residual charts.
