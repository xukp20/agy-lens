# Local Sync Folder (`fs` Backend)

Use any cloud drive folder already synced to your computer: **Google Drive Desktop**, **OneDrive**, **iCloud Drive**, **Dropbox**, **Syncthing**, or any local/NAS folder.

## Setup Steps

1. Create an empty dedicated subfolder inside your cloud drive, for example:
   - **Windows Google Drive**: `D:\Files\googledrive\agy-lens-sync`
   - **Windows OneDrive**: `C:\Users\<you>\OneDrive\agy-lens-sync`
   - **macOS iCloud Drive**: `~/Library/Mobile Documents/com~apple~CloudDocs/agy-lens-sync`
   - **Dropbox**: `~/Dropbox/agy-lens-sync`
2. Configure via **Settings → Multi-Device Sync → Remote Storage → Folder** or CLI:
   ```bash
   export AGY_SYNC_PASS="your-strong-passphrase"
   agy-lens sync folder-init "D:\Files\googledrive\agy-lens-sync" --passphrase-env AGY_SYNC_PASS --remember-key
   agy-lens sync now
   ```
3. On your second machine, point to the same synced subfolder and enter the same E2EE passphrase.

## Notes & Safety

- AGY Lens uses immutable generation files (`gens/gen-<seq>-<hash>.enc`) on `fs` backends so cloud-sync delays or conflicted copies never silently corrupt peer state.
- Symlinks and Windows directory junctions inside the sync folder are rejected for security.
- If a cloud client creates a `"conflicted copy"` file, AGY Lens warns without crashing and surfaces any equal-sequence fork cleanly.
