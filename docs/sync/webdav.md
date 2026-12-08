# WebDAV Storage (`webdav` Backend: 坚果云 / InfiniCLOUD / Nextcloud / Alist / Generic)

Works with any RFC 4918 compliant WebDAV server using Basic Auth (or Bearer Token).

## 1. 坚果云 (Jianguoyun — China Friendly, No Desktop App Required!)

> **No desktop client needed!** You can enable WebDAV directly in the web console (or mobile web).

1. Sign in to [jianguoyun.com](https://www.jianguoyun.com) → **账户信息 (Account Info) → 安全选项 (Security) → 第三方应用管理 (Third-Party App Management)**.
2. Click **添加应用 (Add App)**, name it `agy-lens`, and click **生成密码 (Generate Password)**.
3. Note:
   - **Server URL**: `https://dav.jianguoyun.com/dav/`
   - **Username**: your Jianguoyun login email
   - **App Password**: the generated third-party password (NOT your login password!)
   - **Subfolder Prefix**: **MUST be non-empty** (e.g. `agy-lens`) — Jianguoyun disallows creating files directly in `/dav/` root! AGY Lens automatically creates the subfolder via `MKCOL`.
4. Configure via CLI or Settings (**WebDAV → 坚果云** preset):
   ```bash
   export DAV_PASS="your-app-password"
   export AGY_SYNC_PASS="your-e2ee-passphrase"
   agy-lens sync configure --type webdav \
     --url "https://dav.jianguoyun.com/dav/" \
     --prefix agy-lens \
     --username "you@example.com" \
     --password-env DAV_PASS \
     --passphrase-env AGY_SYNC_PASS \
     --remember-key
   agy-lens sync now
   ```
- **Rate limit note**: Jianguoyun free accounts have a request rate limit (~600 req/30min). AGY Lens caches directory creation and skips unchanged blobs/months to minimize requests.

## 2. InfiniCLOUD (TeraCLOUD — 20 GB+ Free WebDAV)

1. Sign in to [infini-cloud.net](https://infini-cloud.net) → **My Page → Apps Connection**.
2. Enable **Turn on Apps Connection** to view your **user-specific server URL** (e.g. `https://<node>.teracloud.jp/dav/`), **User ID**, and **Apps Password**.
   - **Important**: Reissuing an Apps Password invalidates the previous one on all other connected devices.
3. Configure with `--url "https://<node>.teracloud.jp/dav/" --prefix agy-lens --username <userId> --password-env DAV_PASS`.

## 3. Nextcloud / OwnCloud / Alist / `rclone serve webdav` / Generic WebDAV

- **Nextcloud**: URL `https://<host>/remote.php/dav/files/<username>/`, create an App Password under **Settings → Security → Devices & sessions**, prefix `agy-lens`.
- **Alist / OpenList**: URL `https://<host>/dav/<mount>/`, use an account with WebDAV Read+Write permission.
- **Local / LAN testing with `rclone`**:
  ```bash
  rclone serve webdav ./dav-root --addr 127.0.0.1:8088 --user agy --pass secret123
  ```
  Then point AGY Lens WebDAV URL to `http://127.0.0.1:8088/` with prefix `agy-lens`.
