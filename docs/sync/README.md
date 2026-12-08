# AGY Lens Multi-Device Sync — Architecture, Backend Comparison & Live Benchmarks

[中文文档](../zh-CN/sync/README.md) · Individual Setup Guides: [Cloudflare R2 / S3](./cloudflare-r2.md) · [WebDAV (Jianguoyun / InfiniCLOUD / Nextcloud)](./webdav.md) · [Local Sync Folders](./local-folder.md) · [GitHub Private Repo](./github.md) · [Self-Hosted HTTP / sync-hub](./self-hosted.md)

AGY Lens multi-device sync is **local-first, zero-dependency, and end-to-end encrypted (E2EE)** (`scrypt` + per-blob `HKDF-SHA256` + `AES-256-GCM` with domain-bound AAD). Every machine writes exclusively under its own `machines/<machine_id>/` prefix using immutable content-addressed blobs (`<= 512 KiB`) and merges peers atomically on read.

---

## 1. Storage Categories & Real-World Provider Comparison

### Category Summary

| Category | Representative Providers | Protocol Capabilities | Setup Friction | Best For |
|---|---|---|---|---|
| **Object Storage (`s3`)** | **Cloudflare R2**, AWS S3, Backblaze B2, MinIO | Complete listing, native `If-Match`/`If-None-Match` locks, 6x parallel I/O, zero commit spam | Medium (1-time bucket + token) | **Best overall 3-OS cloud primary (Windows + Linux + macOS)** |
| **WebDAV (`webdav`)** | **坚果云 (Jianguoyun)**, **InfiniCLOUD**, Nextcloud, Alist | Basic/Bearer auth, 2–3x conservative concurrency, directory cache, no native `If-Match` lock | Low (app password only, no desktop client) | **Best zero-proxy China mainland primary/backup (Jianguoyun)** or self-hosted NAS |
| **Local Sync Folders (`fs`)** | **Google Drive**, **OneDrive**, **iCloud**, Dropbox | Immutable `gens/gen-<seq>-<hash>.enc` (handles drive conflicts safely), zero cloud tokens | Lowest (auto-detected path) | **Desktop-only users** (no headless Linux support without rclone/mount) |
| **Git Hosting (`github`)** | **GitHub Private Repo** (`gh` CLI or fine-grained PAT) | Atomic single-commit Git Data API `putBatch()`, conditional ref updates | Low (`gh` CLI 1-click repo create) | Developers who want Git auditability; **not recommended for frequent sync** due to commit growth & slower latency |
| **Self-Hosted HTTP (`http`)** | Built-in `agy-lens sync-hub`, Cloudflare Worker + R2 | Full conditional `If-Match`/`If-None-Match`, 6x parallel I/O | Medium (VPS / Docker / Worker) | Full sovereignty, private LAN/Tailscale sync |
| **Offline / One-Shot** | SSH Bootstrap (`--from-ssh`), `.agylens` Encrypted Bundles | Zero cloud dependency, full anti-rollback + multi-peer snapshot | Lowest | Air-gapped transfers, initial seeding from a remote GPU/dev box |

---

### Real 3-OS Live Benchmarks (Measured Hands-On)

> **Methodology**: Measured on **2026-12-08/09** across 3 physical machines:
> - **Windows**: Desktop (`XKP-Y9000P`, China mainland + local proxy)
> - **Linux**: Headless GPU server (`k8s-gpu`, China mainland datacenter)
> - **macOS**: Laptop (`MacBook`, China mainland)
> - **Workload**: `testConnection()` + **5 parallel 6 KiB writes + 5 parallel 6 KiB reads** (equivalent to a typical full initial generation of 5 encrypted shards), using AGY Lens's built-in concurrency limits (`s3`: 6, `webdav`: 2w/3r, `github`: `putBatch` single atomic commit) and automatic transient retries. All benchmark objects were deleted immediately after timing.

| Provider | Free Tier | Windows (Conn / 5W+5R) | Linux `k8s-gpu` (Conn / 5W+5R) | macOS (Conn / 5W+5R) | Practical Verdict & Pitfalls |
|---|---|---|---|---|---|
| **Cloudflare R2 (`s3`)** | 10 GB storage, 1M writes / 10M reads/mo, zero egress | **0.79s** / **2.77s** (2.01s W + 0.76s R) | **1.26s** / **1.67s** (0.85s W + 0.82s R) | **1.64s** / **4.57s** (3.11s W + 1.46s R) | **Top choice for 3-OS daily sync.** Strongest protocol guarantees (`If-Match` / `If-None-Match`), fastest overall reads, zero commit clutter. Retry + SigV4 re-signing handles transient network drops cleanly. |
| **坚果云 Jianguoyun (`webdav`)** | Free tier (~1 GB/mo upload, ~600 req/30 min rate cap) | **1.03s** / **3.07s** (1.57s W + 1.50s R) | **0.14s** / **0.19s** (0.13s W + 0.06s R) | **1.76s** / **5.02s** (2.50s W + 2.51s R) | **Fastest zero-proxy China mainland option** (sub-200ms on mainland servers!). **Pitfall**: Always set URL to `https://dav.jianguoyun.com/dav/我的坚果云/` + prefix `agy-lens-sync` rather than `/dav/` root, because top-level sync folders cannot be deleted via WebDAV API. |
| **InfiniCLOUD (`webdav`)** | 20 GB+ free WebDAV (Japan servers) | 7.00s / **2.69s** (1.68s W + 1.00s R) | 5.86s / **3.12s** (1.59s W + 1.53s R) | 12.53s / **7.49s** (4.53s W + 2.96s R) | Solid free 20 GB backup remote once connected, but initial `PROPFIND` handshake is noticeably slower (6–12s). Reissuing Apps Password revokes all existing devices. |
| **GitHub Private Repo (`github`)** | Unlimited private repos | 1.53s / ~10.7s end-to-end (`putBatch`) | ~1.5s / ~10s end-to-end (`putBatch`) | Requires PAT or `gh auth login` | `putBatch` cut initial push from ~28s (18 serial calls) to ~10s (1 atomic commit), **but** frequent background sync still accumulates Git commits over time. Best kept as a secondary/archival remote rather than primary. |
| **Google Drive / OneDrive / iCloud (`fs`)** | Depends on drive plan | **0.13s** (GDrive) / **0.01s** (OneDrive) local I/O | N/A (no desktop sync app) | Local I/O (`iCloud` auto-detected) | Instant local writes; cloud propagation depends on OS desktop sync client. Enable "Always keep on this device" to prevent cloud-only placeholder stalls. |
| **Self-Hosted `sync-hub` (`http`)** | Free (your VPS/NAS) | LAN/VPS latency (<50ms LAN) | LAN/VPS latency | LAN/VPS latency | Full conditional locks + 6x parallelism; put behind HTTPS reverse proxy (Caddy/Nginx) for internet use. |

### Quick Selection Cheat Sheet
- **Best 3-OS Primary (Windows + Linux + macOS)**: **Cloudflare R2** ([setup guide](./cloudflare-r2.md)) — save **坚果云** as a one-click backup profile.
- **Best Zero-Proxy Mainland China Primary**: **坚果云 WebDAV** ([setup guide](./webdav.md)).
- **Best Zero-Token Desktop-Only (Win + Mac)**: **Google Drive / OneDrive / iCloud** ([setup guide](./local-folder.md)).
- **Best Air-Gapped / One-Off Transfer**: `agy-lens sync bootstrap --from-ssh <host>` or `.agylens` encrypted offline bundles.

---

## 2. Privacy Boundary & Shared Remote Profiles

### What Is Synced vs. Never Uploaded
- **Synced (E2EE)**:
  - Account catalog (name, color, note, email, tier) & account merge tombstones
  - Quota anchors & global resets
  - Anonymized usage rollups (1-min recent / 1-hr historical counts by model & pool)
  - *(Optional, ON for structure / **OFF by default for credentials**)* Cloud remote profile definitions (`s3`, `webdav`, `http`, `github` templates) & deletion tombstones, so backup remotes stay aligned across your machines.
- **Never Uploaded**:
  - Conversation prompts/responses, titles, conversation IDs, workspace paths, filenames, raw `turns` rows, local `account_switches` timeline, or OAuth credentials.
  - Local desktop sync folder paths (`type: 'fs'`) and machine-local `gh_cli` tokens.
  - Offline `.agylens` / `.json` bundles and SSH bootstrap output **never** include `remote_profiles` or cloud storage credentials.

### Trust Model (Important!)
- **Storage Provider Threat**: E2EE (`scrypt` + per-blob `HKDF-SHA256` + `AES-256-GCM`) ensures your cloud provider (Cloudflare, Jianguoyun, GitHub, etc.) never sees plaintext usage data or shared credentials.
- **Peer Device Threat**: E2EE does **not** protect against a compromised device that already belongs to the same sync group (since every unlocked peer holds the group `masterKey`). Therefore:
  - **Shared cloud credentials (`shareRemoteCredentials`) are OFF by default** and require explicit opt-in only for groups consisting solely of your own trusted devices.
  - Imported peer configs undergo **strict static-only anti-SSRF validation** (rejecting `fs`, non-HTTPS, URL userinfo, loopback, RFC1918 private ranges, and cloud metadata IPs like `169.254.169.254`) and are never auto-connected.
  - Active-remote migration notices (`migratedTo`) **never auto-switch** — peers show an explicit confirmation banner with the full canonical destination and verify target `meta.json` HMAC before switching.
  - If any device is lost or compromised: **revoke its cloud storage access/tokens AND rotate the sync group passphrase** (`agy-lens sync rotate-key`).

---

## 3. Three-Layer Key-Loss Fault Tolerance

Forgetting a zero-knowledge passphrase does **not** have to mean losing your sync workflow:

1. **Layer 1 — Emergency Recovery Key (`AGYRK-1-...`)**:
   - Crockford Base32 encoded (case-insensitive, hyphen/newline-tolerant, 4-byte HMAC tamper-evident tag).
   - Generated automatically on new group creation / key rotation / cloud reset, or anytime via **Settings → Sync → Peers & Security → Reveal / Export Recovery Key** (or `agy-lens sync recovery-key --out recovery.txt`).
   - If you forget your passphrase, paste `AGYRK-1-...` directly into any **Unlock** or **Passphrase** input box to unlock immediately, then rotate to a new passphrase.
2. **Layer 2 — Passwordless Rotation from Any Unlocked Device**:
   - Any device with **Remember derived key** enabled (`unlocked: true`) can immediately run **Rotate Key** (`agy-lens sync rotate-key`) to set a brand-new passphrase without remembering the old one.
3. **Layer 3 — Ultimate Fallback: One-Click Reset Cloud Sync Group (Keep Local History)**:
   - Even if every device is locked and no recovery key was saved, use **Forgot Passphrase? Reset Cloud Sync Group** (or `agy-lens sync reset-group --new-passphrase-env NEW_PASS --confirm`).
   - Automatically backs up local SQLite + prior config, clears undecryptable remote blobs, initializes a brand-new sync group with your new passphrase, and pushes 100% of your local history as `seq=1`.

---

## 4. Quick Onboarding for Additional Machines

1. On **Machine A** (already configured), open **Settings → Multi-Device Sync → New Device Onboarding** (or run `agy-lens sync pairing-export --out pair.agylens-profile`).
2. Transfer `pair.agylens-profile` to **Machine B** and share the **6-word pairing code** separately (expires in 15 minutes).
3. On **Machine B**, import the file in Settings (or run `agy-lens sync join pair.agylens-profile --code <words>` to preview destination, then re-run with `--approve --remember-key`). Delete the pairing file afterward.
4. For one-shot pull without cloud storage: `agy-lens sync bootstrap --from-ssh <ssh-host> --dry-run`.
