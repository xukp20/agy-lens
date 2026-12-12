# AGY Lens Repository Guide & Design Principles

AGY Lens is a local-first, strictly read-only Antigravity Desktop & CLI telemetry sidecar plugin and standalone web dashboard.

## 1. Non-Negotiable Architecture & Security Boundaries

- **Zero external runtime dependencies**: Node.js `>= 24.0.0` ESM (`node:sqlite`, `node:http`, vanilla JS/CSS/SVG). Do NOT add npm packages, bundlers, or build steps.
- **Strictly read-only on source DBs**: Antigravity conversation databases are always opened read-only (`{ readOnly: true }`). Never mutate host databases or user `settings.json`.
- **Zero credential touching & zero host injection**: Never read/store OAuth tokens, Keychain/DPAPI secrets, or `sync_credentials.json`; never probe undocumented host RPCs or inject into host UI/ASAR/CDP.
- **Zero compatibility bloat**: Keep schemas and modules clean; prefer fixing root causes over layering dead fallbacks.
- **Verification**: Any code change must pass `HOME=$(mktemp -d) npm test` and `agy plugin validate --strict .` (when touching plugin assets/manifests). Never commit, push, or tag without explicit user approval.

## 2. UI & Product Design Philosophy (Persistent Reference)

All frontend components, popovers, drawers, and data views must adhere to these core principles:

1. **Minimalist High-Signal Density (简洁且高信噪比)**:
   - Surface more *actionable* information through crisp visual encoding (compact progress tracks, tabular numerals, subtle color cues, micro-labels) rather than adding paragraphs, verbose explanations, or redundant badges.
   - Never pack low-value text, filler descriptions, or repetitive labels into tight containers. If a secondary detail is helpful only occasionally, place it in a clean tooltip (`data-tip`) or expandable disclosure rather than cluttering the primary row.
2. **Zero Overflow & Narrow-Sidebar First (绝不溢出、窄栏优先)**:
   - Primary target is a **340px–380px sidecar panel** (plus wide desktop / companion web pop-out and `≤ 310px` mini mode).
   - Every row, popover, and chip must gracefully handle long account names, emails, workspace paths, and both `zh-CN` and `en` copy using `min-width: 0`, `.truncate`, tabular numbers (`.num` / `.mono`), and disciplined wrapping — never clipping buttons or causing horizontal scrollbars.
3. **Native Visual Restraint (原生质感与克制)**:
   - Strictly reuse existing design tokens in `sidecars/lens_panel/web/styles.css` (`--surface`, `--field`, `--fg`, `--fg-muted`, `--border-c`, `--line`, `--accent`, `--ok`, `--warn`, `--err`, `--r-sm`/`--r-md`, etc.) so both **dark and light themes** stay native to Antigravity.
   - Avoid flashy gradients, oversized pills, loud shadows, or "AI dashboard" visual noise. Visual accents (e.g., recommended badges, active states, health tones) must stay quiet and purposeful.
4. **Full i18n, Accessibility & Reuse**:
   - Every user-visible string belongs in `sidecars/lens_panel/web/modules/i18n.js` for both `zh-CN` and `en`.
   - Reuse helpers in `format.js`, `quota_ui.js`, and `app.js` instead of duplicating formatting or quota calculation logic.
   - Preserve keyboard/ARIA semantics (`role`, `aria-checked`, `aria-expanded`, `Escape` dismiss) and avoid layout jumps on toggle or hover.

## 3. Codebase Map

- `bin/agy-lens.mjs`: Zero-dep CLI entrypoint (`serve`, `status`, `account`, `switch`, `config`, `sync`, `sync-hub`).
- `sidecars/lens_panel/lib/`: Backend modules (`server_core.mjs`, `indexer.mjs`, `quota.mjs`, `quota_calibrator.mjs`, `quota_hierarchy.mjs`, `auto_quota.mjs`, `accounts.mjs`, `switch_detector.mjs`, `auth_watcher.mjs`, `cli_login_wizard.mjs`, `sync_engine.mjs`, `prefs_sync.mjs`, `pricing.mjs`, etc.).
- `sidecars/lens_panel/web/`: Frontend (`index.html`, `styles.css`, `app.js`, and `modules/*.js`: `i18n.js`, `format.js`, `api_client.js`, `quota_ui.js`, `analytics_ui.js`, `observatory.js`, `mini_ui.js`, `sync_ui.js`, `settings_ui.js`).
- `scripts/test_*.mjs`: Node built-in test runner suite (`npm test`).
