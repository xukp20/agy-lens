# Quota Monitoring Approaches, Community Evidence & AGY Lens Safety Boundary

**English** | [简体中文](zh-CN/quota-safety-and-architecture.md) · [← Quota Alignment Guide](quota-alignment.md) · [← Back to README](../README.md)

Users frequently ask why AGY Lens does not directly read Google OAuth tokens, query private Google Cloud Code endpoints without installing the CLI, inject UI overlays into the Antigravity App composer, or bundle a built-in multi-account credential switcher.

This document summarizes our technical review of the Antigravity ecosystem (as of December 2026), public Terms of Service updates, and community risk-control reports, explaining why AGY Lens draws its strict read-only, zero-credential boundary.

---

## 1. Five Technical Approaches Compared

| Approach | How It Works | What It Can Read | Compatibility & Maintenance | Risk Assessment |
|---|---|---|---|---|
| **1. Official UI & Official `agy` CLI (`usage --json` / `statusLine`)** | Runs unmodified official `agy` CLI commands or reads user-configured `statusLine` JSON | Bucket-level `5h` / `7d` remaining %, reset timestamps; `email` & `plan_tier` via `statusLine` | Supported public contract across Linux, macOS, Windows | **Low (Official baseline)** |
| **2. Local Loopback LS / Hub Private RPC (`GetUserStatus` / `RetrieveUserQuotaSummary`)** | Discovers running IDE `language_server` or App 2.0 `daemon/hub_*.json` port & CSRF token on `127.0.0.1` | `email`, `userTier`, AI Credits, per-model or group quotas directly from GUI host | Undocumented internal protocol; varies across App 2.0 / IDE / SSH versions; outbound cache TTL is unguaranteed | **Account risk unestablished; high maintenance** |
| **3. CDP Renderer Attachment / `app.asar` Patching** | Connects to Electron remote debugging port or patches packaged host files | DOM/React store state, custom composer overlays | High local security surface (CDP grants full renderer execution); ASAR patches break on host updates | **High local security risk; runtime patching violates ToS** |
| **4. Extracted OAuth Token → Private Google Backend APIs** | Extracts or re-authorizes Google OAuth `refresh_token` and calls private endpoints (`loadCodeAssist`, `fetchAvailableModels`, `retrieveUserQuotaSummary`) | Multi-account quotas, email, tier without local CLI | Breaks when endpoints/headers change; requires managing long-lived OAuth tokens | **High (Explicitly flagged by Google)** |
| **5. Pure Native Multi-Profile Isolation** | Separate user-data & credential storage per account; each signs in through official browser OAuth | Account switching only (quota still needs an authorized source) | OS-dependent isolation (macOS Keychain / Windows Credential Manager / Electron single-instance lock) | **Low (when fully isolated & manual)** |

---

## 2. Representative Community Tools Analyzed

Open-source projects in the Antigravity ecosystem illustrate how these approaches work in practice:

- **Official CLI / Local LS & HUD Monitors**:
  - [`jlcodes99/cockpit-tools`](https://github.com/jlcodes99/cockpit-tools) (`v1.5.10`, Dec 2026): Migrated saved-account quota refreshes to prefer official `agy usage --json` (retaining private API only as fallback), while also offering CDP composer capsules and multi-store credential switching (`state.vscdb`, Keychain, Credential Manager, Secret Service) plus Windows isolated home instances.
  - [`jlcodes99/vscode-antigravity-cockpit`](https://github.com/jlcodes99/vscode-antigravity-cockpit): IDE local mode queries loopback LS `GetUserStatus`; authorized mode queries private Cloud Code endpoints.
  - [`infinitex233/AGY-Monitor`](https://github.com/infinitex233/AGY-Monitor) & [`AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor`](https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor): Discover local/SSH LS/Hub descriptors (`daemon/hub_*.json`) and offer optional CDP overlays. Notably, some App `≥ 2.33` SSH paths require Electron session partition cookies / renderer bridging rather than standalone loopback RPC.
  - [`WhiteBr1ck/agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools): Attaches via CDP to read App renderer React store / internal Cloud Code services and includes a local credential vault & relaunch switcher.
- **OAuth-Managed Switchers & Proxy Pools**:
  - [`lbjlaq/Antigravity-Manager`](https://github.com/lbjlaq/Antigravity-Manager) & [`Draculabo/AntigravityManager`](https://github.com/Draculabo/AntigravityManager): Hold OAuth refresh tokens to poll private Google quota endpoints periodically (every 5–10 min) and expose OpenAI/Anthropic-compatible local proxy pools.
  - [`moon16u/antigravity-account-switcher`](https://github.com/moon16u/antigravity-account-switcher): Avoids direct remote quota polling, focusing on local native-login token vaulting and cold-switch relaunches.
  - [`MultiGravity` (Windows)](https://github.com/rodolford1112/MultiGravity-Multi-Profile-Manager-for-Antigravity): Launches isolated per-account data/home environments where all authentication happens natively in the official client.

---

## 3. Public Policy & Risk-Control Evidence

1. **Google Antigravity Terms of Service (Section 6, updated Dec 1, 2026)** ([antigravity.google/terms](https://antigravity.google/terms/) · [Team clarification](https://x.com/_mohansolo/status/2127598572006744189)):
   - **Explicitly permitted**: Using unmodified official Antigravity runtimes through supported interfaces (CLI headless, ACP, official plugins, hooks, and calling official runtimes from other harnesses).
   - **Explicitly restricted**: Using Antigravity credentials or entitlements outside the official runtime, modifying or bypassing the runtime, proxying subscriptions as raw model APIs, and pooling/sharing/reselling personal plans.
   - **Scope of enforcement**: Clarifies that suspensions under this clause are scoped to Antigravity access (with an appeal path) rather than terminating the entire Google Account.
2. **Even Quota-Only Direct Private API Calls Carry Real Risk (`T3 Code #43026`, Nov 25, 2026)**:
   - Maintainers of `pingdotgg/t3code` documented in [PR #43026](https://github.com/pingdotgg/t3code/pull/43026) that Google informed them calling private quota APIs directly can cause user accounts to be flagged, prompting immediate removal of their quota-probe calls and credential reads (alongside [PR #43087](https://github.com/pingdotgg/t3code/pull/43087) removing legacy client spoofing).
3. **Proxy & Account-Pool Enforcement**:
   - The strongest enforcement evidence involves extracting OAuth tokens to power third-party inference proxies or multi-account pools (e.g., [Gemini CLI discussion #20632](https://github.com/google-gemini/gemini-cli/discussions/20632), [OpenClaw #14203](https://github.com/openclaw/openclaw/issues/14203), [OpenCode #445](https://github.com/NoeFabris/opencode-antigravity-auth/discussions/445), [Antigravity-Manager #3919](https://github.com/lbjlaq/Antigravity-Manager/issues/3919)), resulting in upstream `403 PERMISSION_DENIED` / `TOS_VIOLATION` responses.
4. **In-Place Credential Swapping & Verification Loops**:
   - Community reports show that swapping credentials without cleanly resetting live renderer state (or retrying aggressively after quota exhaustion) can lead to cross-account session contamination, `403 VALIDATION_REQUIRED` verification loops, or immediate suspension alerts ([Google Developer Forum #209104](https://discuss.ai.google.dev/t/teamwork-kept-retrying-after-quota-ran-out-now-every-account-on-this-machine-is-stuck-in-a-verification-loop-windows-app-2-37-0/209104)).
5. **Unified Local Auth Across Desktop Surfaces**:
   - Official documentation ([antigravity.google/docs/install](https://antigravity.google/docs/install/)) notes that Antigravity App, CLI, and IDE share a unified local authentication layer on interactive desktop sessions (while headless Linux SSH servers authenticate the CLI independently).

---

## 4. Why AGY Lens Chooses Its Exact Design Boundary

<p align="center">
  <img src="../assets/screenshots/quota-watcher-safety.png" alt="Metadata-Only Switch Watcher, Official CLI Flow, and Zero-Credential Safety Firewall" width="100%" />
</p>

> **Diagram Walkthrough**: The diagram illustrates AGY Lens `v1.17.0`'s end-to-end safety loop — the **left column** watches non-secret file metadata (`stat` timestamps / scope updates) or a strictly allowlisted local snapshot without ever opening credentials; the **center column** confines all probing and sign-in strictly to the unmodified official `agy` CLI (suppressing background auto-update flashes on Windows) while hard-blocking all six high-risk techniques in red; the **right column** routes results through the 3-step switch engine (with 1-click lossless undo and 3-state desktop sync) and E2EE cross-device quota parity with wake-from-sleep catch-up.

Based on the evidence above, AGY Lens enforces six hard architectural boundaries:

1. **Zero Credential Reading or Storage in the Core Plugin**: The AGY Lens core plugin (`sidecars/`) never reads OAuth tokens, Keychain/DPAPI entries, cookies, or `state.vscdb` auth blobs, and never sends custom requests to Google's private backend APIs.
2. **Official CLI Only for Built-In Auto Alignment (Zero-PTY Default)**: Routine alignment defaults to zero-PTY `agy login --status` + `agy usage --json` (default 30-minute cooldown, per-pool spend gating: Gemini `$3.00` OR 3P `$0.50`, `≥ 10m` new-window fast path, and `0` idle calls), keeping the isolated temporary-dir `statusLine` PTY probe strictly as an internal on-demand fallback for unknown `plan_tier` or legacy CLI builds (`< 1.5.28`). Ephemeral background probes set `AGY_CLI_DISABLE_AUTO_UPDATE=true` to eliminate Windows console flashes, while Settings provides a dedicated manual `agy update` trigger.
3. **Metadata-Only Login / Switch Event Watcher (Opt-In)**: Instead of polling every 30 seconds or reading tokens, the optional watcher inspects only non-secret filesystem metadata (`stat` timestamps, Linux `-unified` paths, 0-byte `C/D/S` session markers, and `daemon/hub_*.json` / `ls_*.json` filenames), masks self-triggered syncs, applies an external disk gate, auto-mutes noisy sources, and triggers a single official alignment after debounce.
4. **Zero-Persistence Pure-Pipe Official Login Wizard (`agy login --no-browser`)**: Available across **Linux, macOS, and Windows**, the built-in wizard drives unmodified `agy login --no-browser` and `agy logout` over plain stdin/stdout pipes (no PTY emulation; accepts full callback URLs; verifies `accounts.google.com` + PKCE `S256`), immediately discards one-time codes from memory, and never persists or logs them.
5. **Clean Decoupling via Read-Only `external_quota.json` (Opt-In)**: Users who consciously choose an external companion tool can feed AGY Lens a strict, schema-allowlisted, zero-secret local JSON snapshot (`≤ 32 KiB`, `O_NOFOLLOW` symlink-rejected, secret-keys-rejected) without compromising AGY Lens's own safety boundary.
6. **Physical & Packaging Isolation for the Optional Local Account Switcher (`v1.19.0`)**: For users who explicitly want one-click local switching across their own personal accounts, the standalone module lives strictly under `extras/account-switcher/` — **excluded from `npm pack` and in-panel auto-updates, zero `import` from `sidecars/`, zero third-party deps, zero outbound network, and zero background token refresh or quota polling**. It installs locally into a dedicated state directory only after explicit confirmation of its risk notice, and AGY Lens interacts with it solely via subprocesses and non-secret metadata/receipts (noting clearly that while static local credential swapping minimizes exposure, no switcher can guarantee zero risk).
