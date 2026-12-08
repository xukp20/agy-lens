# GitHub Private Repository (`github` Backend)

[← Back to Sync Overview & 3-OS Benchmarks](./README.md)

Store encrypted sync shards inside a **private** GitHub repository on a dedicated branch (`agy-lens-sync` by default).

> **Note on Primary Backend Choice**: While AGY Lens uses the GitHub Git Data API (`putBatch`) to publish each sync as a **single atomic commit**, frequent background syncing still grows Git commit history over time and has higher latency (~10s) than Cloudflare R2 (~1.7–4.6s) or Jianguoyun WebDAV (~0.2–5s). We recommend **Cloudflare R2** or **WebDAV** as your primary sync backend and GitHub as an optional backup/archival remote.

## Option A: Local `gh` CLI Auth (Fastest on Machines with `gh auth login`)

1. Ensure GitHub CLI is signed in (`gh auth login`).
2. In **Settings → Multi-Device Sync → Remote Storage → GitHub**:
   - AGY Lens auto-detects your GitHub username (`owner`), repo `agy-lens-sync`, and branch `agy-lens-sync`.
   - Select **Local `gh` CLI Auth** (tokens are fetched in-memory on demand and never written to disk).
   - Click **Create Private Repo (1-Click)** if `agy-lens-sync` does not exist yet.
   - Enter your E2EE passphrase, click **Test Connection → Save & Enable**.
3. Or via CLI:
   ```bash
   export AGY_SYNC_PASS="your-strong-passphrase"
   agy-lens sync configure --type github \
     --owner <your-github-username> \
     --repo agy-lens-sync \
     --branch agy-lens-sync \
     --auth-mode gh_cli \
     --create-repo \
     --passphrase-env AGY_SYNC_PASS \
     --remember-key
   agy-lens sync now
   ```
   *(Note: `gh_cli` auth stays strictly local to the machine and is never sealed into pairing files or shared across devices.)*

## Option B: Fine-Grained Personal Access Token (PAT — Best for Cross-Machine Pairing)

1. Create a private repository named `agy-lens-sync` (via web UI or `gh repo create agy-lens-sync --private`).
2. Go to **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
3. Set **Repository access → Only select repositories** → choose `agy-lens-sync`.
4. Under **Repository permissions**, grant **Contents: Read and write** (no other permissions needed).
5. Configure AGY Lens with `--auth-mode pat --token-env GITHUB_SYNC_TOKEN`:
   ```bash
   export GITHUB_SYNC_TOKEN="github_pat_..."
   export AGY_SYNC_PASS="your-strong-passphrase"
   agy-lens sync configure --type github \
     --owner <your-github-username> \
     --repo agy-lens-sync \
     --branch agy-lens-sync \
     --auth-mode pat \
     --token-env GITHUB_SYNC_TOKEN \
     --passphrase-env AGY_SYNC_PASS \
     --remember-key
   agy-lens sync now
   ```

## Technical Notes

- Blobs are chunked to `<= 512 KiB`, uploaded in parallel via `POST /git/blobs`, committed atomically in a single tree+commit+fast-forward ref update, and read via `Accept: application/vnd.github.raw+json`.
- Because Git retains commit history, deleting a peer's current files leaves prior encrypted commits in Git history until the branch is recreated or pruned. Always use a **private** repository and rotate your passphrase if a device is compromised.
