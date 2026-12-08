# GitHub Private Repository (`github` Backend)

Store encrypted sync shards inside a **private** GitHub repository on a dedicated branch (`agy-lens-sync` by default).

## 1. Create a Private Repository

Using GitHub web UI or `gh` CLI:
```bash
gh repo create agy-lens-sync --private --description "Encrypted AGY Lens multi-device telemetry sync"
```

## 2. Create a Fine-Grained Personal Access Token (PAT)

1. Go to **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Set **Repository access → Only select repositories** and choose your `agy-lens-sync` private repo.
3. Under **Repository permissions**, grant **Contents: Read and write** (no other permissions needed!).
4. Copy the generated `github_pat_...` token.

> **Tip**: If you already use `gh auth login`, you can also test quickly with `GH_TOKEN=$(gh auth token)`, though a single-repo fine-grained PAT is recommended for least privilege.

## 3. Configure AGY Lens

In **Settings → Multi-Device Sync → Remote Storage → GitHub** or via CLI:
```bash
export GITHUB_SYNC_TOKEN="github_pat_..."
export AGY_SYNC_PASS="your-strong-passphrase"
agy-lens sync configure --type github \
  --owner <your-github-username> \
  --repo agy-lens-sync \
  --branch agy-lens-sync \
  --token-env GITHUB_SYNC_TOKEN \
  --passphrase-env AGY_SYNC_PASS \
  --remember-key
agy-lens sync now
```

## Notes

- Blobs are automatically chunked to `<= 512 KiB` and read via `Accept: application/vnd.github.raw+json`.
- Because Git retains commit history, deleting a peer's current files leaves prior encrypted commits in Git history until the branch is recreated or pruned. Always use a **private** repository and rotate your passphrase if a device is compromised.
