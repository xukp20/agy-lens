# WebDAV Storage (`webdav` Backend: 坚果云 / InfiniCLOUD / Nextcloud / Alist / Generic)

[← Back to Sync Overview & 3-OS Benchmarks](./README.md)

Works with any RFC 4918 compliant WebDAV server using Basic Auth (or Bearer Token), with automatic `MKCOL` deduplication, conservative concurrency (2 writes / 3 reads), and jittered retry on transient drops or `429`/`503`.

## 1. 坚果云 (Jianguoyun — Fastest Zero-Proxy Mainland China Option)

> **No desktop client needed!** Enable WebDAV directly in the web console.

1. Sign in to [jianguoyun.com](https://www.jianguoyun.com) → **账户信息 (Account Info) → 安全选项 (Security) → 第三方应用管理 (Third-Party App Management)**.
2. Click **添加应用 (Add App)**, name it `agy-lens`, and click **生成密码 (Generate Password)**.
3. Recommended settings (**Important**):
   - **Server URL**: `https://dav.jianguoyun.com/dav/我的坚果云/` *(recommended! Placing the sync folder inside an existing top-level sync folder like `我的坚果云` lets you cleanly rename or delete the subfolder later; Jianguoyun forbids deleting top-level folders directly under `/dav/` via WebDAV API.)*
   - **Subfolder Prefix**: `agy-lens-sync` (must be non-empty; AGY Lens creates it automatically via `MKCOL`).
   - **Username**: your Jianguoyun login email.
   - **App Password**: the generated third-party password (NOT your login password).
4. Configure via Settings (**WebDAV → 坚果云** preset) or CLI:
   ```bash
   export DAV_PASS="your-app-password"
   export AGY_SYNC_PASS="your-e2ee-passphrase"
   agy-lens sync configure --type webdav \
     --preset jianguoyun \
     --url "https://dav.jianguoyun.com/dav/我的坚果云/" \
     --prefix agy-lens-sync \
     --username "you@example.com" \
     --password-env DAV_PASS \
     --passphrase-env AGY_SYNC_PASS \
     --remember-key
   agy-lens sync now
   ```
- **Rate limit note**: Jianguoyun free accounts enforce ~600 req / 30 min. AGY Lens deduplicates directory `MKCOL` calls, uses conservative concurrency, and skips unchanged blobs/months to stay well within limits.

## 2. InfiniCLOUD (TeraCLOUD — 20 GB+ Free WebDAV)

1. Sign in to [infini-cloud.net](https://infini-cloud.net) → **My Page → Apps Connection**.
2. Enable **Turn on Apps Connection** to view your **user-specific server URL** (e.g. `https://<node>.teracloud.jp/dav/`), **User ID**, and **Apps Password**.
   - **Important**: Reissuing an Apps Password invalidates the previous one on all connected devices.
3. Configure via Settings (**WebDAV → InfiniCLOUD**) or CLI:
   `--url "https://<node>.teracloud.jp/dav/" --prefix agy-lens-sync --username <userId> --password-env DAV_PASS`.

## 3. Nextcloud / OwnCloud / Alist / `rclone serve webdav` / Generic WebDAV

- **Nextcloud**: URL `https://<host>/remote.php/dav/files/<username>/`, create an App Password under **Settings → Security → Devices & sessions**, prefix `agy-lens-sync`.
- **Alist / OpenList**: URL `https://<host>/dav/<mount>/`, use an account with WebDAV Read+Write permission.
- **Local / LAN testing with `rclone`**:
  ```bash
  rclone serve webdav ./dav-root --addr 127.0.0.1:8088 --user agy --pass secret123
  ```
  Then point AGY Lens WebDAV URL to `http://127.0.0.1:8088/` with prefix `agy-lens-sync`.
