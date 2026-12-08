# AGY Lens Multi-Device Sync — Storage Setup Guides

AGY Lens multi-device sync is **local-first, zero-dependency, and end-to-end encrypted (E2EE)** (`scrypt` + `HKDF-SHA256` + `AES-256-GCM`). Every machine writes exclusively under its own `machines/<machine_id>/` prefix using immutable content-addressed blobs and merges peers on read.

## Privacy & Trust Boundary

- **Synced (E2EE)**: Shared account catalog (name, color, note, email, tier), quota anchors & global resets, and anonymized usage aggregates (1-min recent / 1-hr historical counts by model & pool).
- **Never Uploaded**: Conversation prompts/responses, titles, conversation IDs, workspace paths, filenames, raw `turns` rows, local `account_switches` timeline, OAuth credentials, or `sync_credentials.json`.
- **Trust Model & Revocation**: All devices in a sync group share a user-chosen passphrase. If a device is lost or compromised, **both** revoke its cloud storage access/token **and** rotate the sync passphrase (`agy-lens sync rotate-key` or Settings → Sync → Rotate Key).

## Storage Backend Comparison

| Backend | Guide | Free Tier | CN / Global Access | Best For |
|---|---|---|---|---|
| **Local Sync Folder (`fs`)** | [local-folder.md](./local-folder.md) | Depends on cloud drive | Depends on drive | Zero-token desktop sync via Google Drive, OneDrive, iCloud, Dropbox |
| **GitHub Private Repo (`github`)** | [github.md](./github.md) | Unlimited private repos | Global (proxy in CN if needed) | Developers already using GitHub / `gh` CLI |
| **Cloudflare R2 / S3 (`s3`)** | [cloudflare-r2.md](./cloudflare-r2.md) | 10 GB + 1M writes / 10M reads/mo free (R2) | Fast globally & CN | **Recommended cloud backend**: conditional writes, fast, zero egress |
| **WebDAV (`webdav`)** | [webdav.md](./webdav.md) | 坚果云 free tier / InfiniCLOUD 20 GB+ / Nextcloud | 坚果云 native CN; InfiniCLOUD JP | Native China access (坚果云, no desktop app needed) or personal NAS/Alist |
| **Self-Hosted HTTP (`http`)** | [self-hosted.md](./self-hosted.md) | Self-hosted / CF Worker free tier | Full control | Built-in `agy-lens sync-hub` on Linux VPS/NAS or Cloudflare Worker + R2 |
| **Offline / SSH** | Below | N/A | Direct LAN / SSH | One-shot bootstrap (`--from-ssh`) or air-gapped `.agylens` export/import |

## Quick Onboarding for a Second Machine

1. On **Machine A** (already configured), open **Settings → Multi-Device Sync → New Device Onboarding** (or run `agy-lens sync pairing-export --out pair.agylens-profile`).
2. Transfer `pair.agylens-profile` securely to **Machine B** and note the **6-word pairing code** (valid for 15 minutes).
3. On **Machine B**, import the profile in Settings (or run `agy-lens sync join pair.agylens-profile --code <words>` to preview the destination, then re-run with `--approve`). Delete the profile file afterward.
4. For one-shot pull without cloud storage: `agy-lens sync bootstrap --from-ssh <ssh-host> --dry-run`.
