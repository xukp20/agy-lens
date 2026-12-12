# Quota Alignment & Cycle Budget Calibration (Module #7)

**English** | [简体中文](zh-CN/quota-alignment.md) · [← Back to README](../README.md)

AGY Lens tracks independent **`7d` weekly** and **`5h` short-window** quota cycles for **Gemini** (including Argon) and **Third-Party** (Claude & GPT) pools, combining local API-equivalent spend with remaining-quota anchors to estimate implied cycle budgets, cross-window ratios, and consumption pace.

> **Why official CLI only & zero credential access?** See [Quota Safety & Architecture Rationale](quota-safety-and-architecture.md) for our comparison of community monitoring/switching approaches, public ToS Section 6 & risk-control evidence, and AGY Lens's design boundary.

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

- **Official Local CLI Only**: Defaults background polling to `agy usage --json` (automatically falling back to `agy -p "/usage" --output-format json` on older CLI builds) via safe `execFile` (no shell interpolation, `windowsHide: true`, `cwd: os.tmpdir()`). Verified to consume `0` model tokens, create `0` conversation databases, never read OAuth credential files, and never probe undocumented local RPC endpoints.
- **Strict `num_turns === 0` Safety Guard & Multi-Layer Parser**: Rejects any response that executes a model turn; parses official JSON schemas (`groups[].buckets[]`, flat `buckets`, keyed `quota` map) with tabular/TUI text fallback.
- **Flexible Activity-Gated Sync (0 Idle Calls)**: Background sync triggers on cooldown (default **`30m`**, configurable down to `5m`), new turns (default `>= 5`), and per-pool spend (**Gemini `>= $3.00` OR Third-Party `>= $0.50`**, both configurable down to `$0`), plus a **`>= 10m` new-window fast path** after a crossed `5h`/`7d` reset sees its first post-reset turn, and immediate debounced pass-through on optional metadata-only login/switch watcher events.
  - Zero calls while idle; exponential backoff on transient failures; automatically pauses within `±5m` of a multi-account switch point.
- **Cross-Platform Support**: Automatically resolves `agy` across macOS, Linux, and Windows (`PATH` + `.exe/.cmd/.bat` + OS fallback directories for minimal Desktop GUI environments), retries once without `ALL_PROXY` when HTTP + SOCKS proxies conflict, and shows OS-specific install & login instructions when the CLI is missing.
- **Manual Compatibility & Precision Protection**:
  - Defaults to recording both **`7d` and `5h`** windows (configurable; persisted `include5h: false` preferences are preserved across upgrades).
  - Tags automatic records with an `Auto` badge (`anchor_source = 'auto_agy_cli'`) and never overwrites or deletes manual anchors.
  - Protects `0.01%`-precision cycles from being degraded by coarse (`0.1%` / `1.0%`) fallback readings, deduplicates unchanged reads, skips unstarted `100%` idle readings after a reset, and prioritizes manual explicit reset timestamps at equal precision.

## 3. Official Global Resets & First-Turn-Triggered Rollover

- **Official Global Resets**: Located at the bottom of **Settings → Auto Quota Alignment** (usable even when Auto Sync is OFF). Record an official all-account quota reset for **now** or a **retroactive timestamp** across `Gemini`, `Third-Party`, or `All` pools—and undo/delete it losslessly at any time without corrupting historical calibration.
- **First-Turn-Triggered Timer**: Matches real platform rollover behavior for both natural cycle expirations and official global resets—accounts stay full (`100%`, displayed as `Reset`) with no countdown until their first post-reset turn starts the new window.

## 4. Two-Pass Cycle Segmentation & `M / C / O` Weight Calibration

- **Dynamic Reset Inheritance**: Persists only explicit `reset_at` timestamps and derives cycle inheritance dynamically at read time; editing or clearing any anchor's reset time recomputes cycles immediately with zero stale copies.
- **Jitter Tolerance & Early-Reset Splitting**: Uses precision-interval intersection so coarse countdown jitter (`e.g. 6d 23h`) merges cleanly into one cycle, while official early resets (`<= W/2`) split cleanly into disjoint cycles without false `Reset conflict` warnings.
- **Rollover & Single-Anchor Bootstrap**: Expired cycles archive automatically while preserving the previous cycle's reference estimate; a single new-cycle snapshot can produce a conservative `100%` start bootstrap estimate (open upper CI bound) before switching smoothly to differential calibration.
- **Orthogonal 3-Factor Weight Calibration (`Model / Cache / Output`)**: Shares default `1.00×` base models with `pricing_defaults.json`, decouples **Model (`M`)**, **Cache-Read (`C`)**, and **Output (`O`)** multipliers across all 8 subsets via profile-grid Huber-WLS, LOOCV, and `VIF < 10`, and renders 95% confidence intervals plus residual charts.

## 5. Hierarchical Log-Space Quota Fusion & Tier Priors (`v1.15.0`)

- **Default Smart Fusion Mode (`Hierarchical`)**: Enabled by default (`useHistory: true`, `useCrossWindow: true`, `useCrossAccount: false`, `useTierPriors: true`; switchable back to `Legacy` single-cycle mode anytime). Combines up to 5 precision-weighted evidence layers in log-space (`θ = ln(P)`):
  - **L0 (Current Cycle)**: Single-cycle estimate from `quota.mjs` / `quota_calibrator.mjs`.
  - **L1 (Same-Account History)**: Collapsed archived `ok` cycles with short exponential half-lives (`7d = 7d`, `5h = 2.5d`, ratio `r = 12d`), daily `5h` sample cap (`≤ 1.5/day`), hard cutoffs on `tierChangedAt` / pricing-reset epochs, and shared drift variance `σ_drift²` added once so precision is bounded above by `1 / σ_drift²`.
  - **L2 (Same-Tier Cross-Account Pooling · Off by Default)**: Optional two-pass symmetric pooling across other unarchived accounts sharing the same tier (`σ_between = 0.25` added once).
  - **One-Way Marginal `7d ↔ 5h` Linking**: Transfers ratio-projected evidence strictly from the higher-precision window to the lower-precision window (`5h → 7d` or `7d → 5h`) with zero iterative feedback loops, and exposes the inline `5h/7d` coupling summary right beside the full-scope comparison row.
  - **L3 (Tier Benchmark Weak Priors)**: Bundled cold-start baselines in `sidecars/lens_panel/data/quota_tier_priors.json` (tagged with `pricingVersion`; defaults: `Pro` `$100/$25` & `$5/$2.5`, `Ultra 5×` `$600/$150` & `$25/$12.5`, `Ultra 20×` `$2400/$600` & `$50/$25`; unverified pools like `free`, `pro_trial`, and `ultra_20x.3p` remain strictly `null`). Acts as a gentle cold-start fallback when local samples are scarce and fades automatically as real cycle data accumulates; supports local overrides and hardened read-only GitHub raw sync (fixed HTTPS allowlist, no redirects, `< 32 KB`, strict schema/clamping).
- **Approximate Attribution Bar**: Detail cards and tooltips display approximate (`≈`) per-layer share breakdowns and mark prior-only estimates with a `Cold-start ref` pill.

## 6. Adaptive Auto Quota Providers & 3-Step Switch Detection (`v1.15.0`–`v1.17.0`)

- **Default Background Provider (`agy_cli_usage`)**: Runs official `agy usage --json` (legacy `-p "/usage"` compatibility fallback is only enabled on manual sync when older CLI builds do not support `usage --json`) with a dual-condition 1970 idle-reset sentinel (`resetAt ≤ 86_400_000 && remainingPct ≥ 99.995`) and local-clock `reset_in_seconds` alignment.
- **On-Demand Identity & Quota Probe (`agy_cli_statusline_probe`)**: Cross-platform temporary PTY probe on **Windows (headless ConPTY + atomic JobObject)**, **Linux**, and **macOS** (`0700` temp dir, inline `--settings`, single-flight lock, `60s` TTL cache, process-group/JobObject cleanup, exponential backoff recovery; never edits user `settings.json`). Waits cleanly until the statusLine payload emits both `email` and `quota` buckets so unbound active accounts auto-bind their email reliably.
- **Passive Read-Only Bridge & External Snapshot Decoupling**: In addition to passive `dataDir/cli_identity.json` reads, AGY Lens supports an opt-in read-only `external_quota.json` snapshot (strict field allowlist, `O_NOFOLLOW`, `≤ 32 KiB`, rejecting all credential keys).
- **Metadata-Only Switch Watcher & Cross-Platform CLI Login Wizard**: An opt-in event watcher monitors non-secret filesystem metadata only (zero credential reads, self-trigger suppression, noisy-source circuit breaker) to align automatically seconds after switching; **Linux, macOS, and Windows** all include a built-in official PKCE S256 CLI login/switch wizard and an explicit manual `agy update` trigger, while ephemeral background probes disable CLI self-updates to keep Windows completely flash-free (see the architecture diagram in [Quota Safety & Architecture](quota-safety-and-architecture.md)).
- **3-Step Switch Detector**: Combines authoritative email matching (`S1`), unified adaptive tolerance fingerprint matching (`S2`), `IDLE_UNCERTAIN` global-reset immunity, local-clock `5h/7d` first-turn back-inference (capped at `≤ 30 min` for A-level auto-apply with lossless undo — syncing both CLI & desktop timelines when `desktopSyncMode=auto` and timelines align, or CLI-only with optional desktop sync CTA when diverged/`prompt`), and a singleton B/C pending confirmation queue that pauses anchor writes until resolved.

## 7. Burn-Rate Pacing, Multi-Account Recommendations & Long-Horizon Scale (`v1.18.0`)

- **Runway & Burn-Rate Pacing (`quota_pacing.mjs`)**: Estimates each active `5h` / `7d` window's burn pace and conservative exhaustion ETA range (`etaRange`) from verified consumption rates, flagging whether your current pace is comfortably under reset (`comfortable` / `steady`) or trending tight (`tight` / `exhausted`) without noisy alerts.
- **Single-Truth Backend Account Recommender**: Evaluates all active accounts across **Gemini** and **Third-Party** pools in one backend pass (shared by the Quota UI and MCP `get_quota_status`), preferring accounts with healthy `5h` and `7d` headroom or soon-to-reset surplus. When multi-device sync is stale (`calibrationComplete === false`), recommendations safely hold back instead of advising from outdated balances.
- **Long-Horizon Payload & Pagination Scaling**: Main dashboard loads use the compact quota projection (`?compact=1`), while Calibration Lab details load lazily on expand and historical `quota_anchors`, `quota_global_resets`, and `account_switches` streams paginate via cursors — keeping months of accumulated history fast and lightweight.
- **Clean New-Account First Snapshot Alignment**: Newly created accounts no longer stamp `tierChangedAt = createdAt`, ensuring the very first official snapshot captured during a switch proposal immediately establishes live progress bars instead of triggering a false cold-start cutoff.
