# Cost Analytics, 16-Week Heatmap & Request Speed (Modules #4, #5 & #8)

**English** | [简体中文](zh-CN/cost-and-speed.md) · [← Back to README](../README.md)

This guide covers API-equivalent cost accounting (**Module #4**), the 16-week usage calendar heatmap (**Module #5**), and the on-demand Request Log & Speed module (**Module #8**).

<p align="center">
  <img src="../assets/screenshots/cost-calendar.png" alt="Cost Analytics, 16-Week Heatmap, and Request Speed" width="100%" />
</p>

---

## 1. Models & Long-Context API-Equivalent Cost (Module #4)

- **Tiered Long-Context Pricing**: Automatically applies >200K input pricing tiers where applicable while keeping flat-1M models accurate (`Gemini 4 Neon`, `Claude Opus 5.5`, etc.).
- **Pure API Pricing Baseline**: Always computes pure API-equivalent USD cost (never multiplied by quota calibration factors) alongside estimated Prompt Cache savings.
- **Model, Session & Workspace Views**: Switch between **By Model**, **Top Sessions**, and **By Workspace**, and sort by `Cost`, `Tokens`, `Turns`, or `Cache%` (selecting true Top-20 sessions per sort dimension). Click any session row to pin and inspect it in Live Context & Cache Diagnostics.
- **Minute-Level Custom Range**: Global header range pills support `Today / 5h / 7d / 30d / All / Custom`, where `Custom` uses minute-precision `datetime-local` bounds with strict validation.

### Customizing Model Pricing & Unknown Variant Inheritance (`v1.18.0`)

1. **Built-in Defaults**: Shipped in `sidecars/lens_panel/lib/pricing_defaults.json`.
2. **Optional Remote Sync**: Disabled by default; click **Sync Remote Pricing** (or enable auto-sync) in **Settings → Model Pricing** to pull public model rates.
3. **Local Overrides**: Edit any model's `input`, `output`, `cacheRead`, or long-context threshold right inside Settings; overrides persist in `pricing_overrides.json` inside your local sidecar data directory and survive plugin updates.
4. **Separate-Row Variant Display & Inherited Pricing**: When a newly rolled-out model variant (e.g. `gemini-4-neon-s`) is not yet in the built-in table, AGY Lens keeps it on its **own row** with an inline raw model ID badge rather than silently folding it into the parent row. If matched via observed `model_enum` or a strict safe variant suffix, it automatically inherits the parent model's rates with an **`Inherited`** pill and a subtle notice at the bottom linking directly to its editable row in **Settings → Model Pricing**; pricing-sensitive suffixes (such as `-fast`, `-mini`, `-thinking`, or numeric tier suffixes) are never guessed and remain clearly flagged as unpriced.
5. **One-Click Redacted Report Export**: Click **Export** in the Cost Analysis header to export structured **JSON / Markdown / CSV** reports across Windows, macOS, Linux desktop, and headless Linux servers (see [Usage Reports, Diagnostics & Opt-In MCP](cli-reports-and-mcp.md)).

## 2. All-Time Calendar & 16-Week Heatmap (Module #5)

- **4-Horizon Summary Strip**: Switches instantly across **`Today`**, **`This Week`**, **`Last 30d`**, and **`All-Time`** (backed by cached all-history daily aggregation), fully synchronized with **`API $`**, **`Tokens`**, and **`Turns`**.
- **16-Week Daily Heatmap & Click-to-Drill-Down**: Visualizes daily density and consecutive active streaks; click any day cell to inspect that day's conversations and jump straight into any session.

## 3. Request Log & Speed (Module #8)

- **Unified 4-Column KPI Strip & Latest Footer**: Mirrors Global Cache Observatory with a compact 4-column KPI strip (`Requests`, `TTFT`, `TPS`, `Output / API $`) plus a lightweight latest-request hairline strip.
- **On-Demand SQL Pagination (`GET /api/requests`)**: Keeps dashboard refreshes fast even with tens of thousands of turns; supports filtering by model, source (`Desktop` / `CLI`), `0%` misses, and slow requests, plus multi-column sorting.
- **Compact Single-Row Feed**: Displays `uncached / cacheRead / out`, cache hit %, `TTFT`, Decode & End-to-End `TPS`, and pure API cost on a single compact row; click any row to expand thinking/visible split, timing breakdown, cache saved, and `provider_request_id`.
- **Speed & Periods View**: Provides an orthogonal **`Token-Weighted` | `Per-Req P50`** aggregation switch, per-model speed comparisons, and `1h / 5h / 1d / 7d` period summaries (filtering out `<50ms` timing outliers).
