# Cloudflare R2 & S3-Compatible Object Storage (`s3` Backend)

Supports **Cloudflare R2** (recommended free tier), **AWS S3**, **Backblaze B2**, **MinIO**, and any S3-compatible endpoint using zero-dependency AWS Signature V4 (`SigV4`).

## Cloudflare R2 Setup (Free Tier: 10 GB, Zero Egress)

1. Log in to **Cloudflare Dashboard → R2 Object Storage**.
2. Click **Create bucket**, name it e.g. `agy-lens` (keep it **private** — do NOT enable public access).
3. Go to **R2 → Manage R2 API Tokens → Create API token**:
   - **Permissions**: **Object Read & Write**
   - **Specify bucket(s)**: select only `agy-lens`
4. Copy the three values shown once:
   - **Access Key ID**
   - **Secret Access Key**
   - **S3 API Endpoint**: `https://<account_id>.r2.cloudflarestorage.com`
5. Configure AGY Lens in **Settings → Multi-Device Sync → S3 / R2** (select preset **Cloudflare R2**) or CLI:
   ```bash
   export R2_ACCESS_KEY="..."
   export R2_SECRET_KEY="..."
   export AGY_SYNC_PASS="your-strong-passphrase"
   agy-lens sync configure --type s3 \
     --endpoint "https://<account_id>.r2.cloudflarestorage.com" \
     --bucket agy-lens \
     --region auto \
     --prefix sync \
     --access-key-env R2_ACCESS_KEY \
     --secret-key-env R2_SECRET_KEY \
     --passphrase-env AGY_SYNC_PASS \
     --remember-key
   agy-lens sync now
   ```

## AWS S3 / Backblaze B2 / MinIO / Generic S3

- **AWS S3**: Endpoint `https://s3.<region>.amazonaws.com`, Region `<region>` (e.g. `us-east-1`), IAM user scoped to `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on the bucket.
- **Backblaze B2**: Endpoint `https://s3.<region>.backblazeb2.com`, Region `<region>`, Application Key scoped to the bucket.
- **MinIO / Generic S3**: Use your HTTPS endpoint (loopback `http://127.0.0.1:...` is allowed for local testing). Path-style addressing is enabled by default; pass `--virtual-host` if your provider requires virtual-hosted-style URLs.
