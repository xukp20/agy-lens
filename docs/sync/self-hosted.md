# Self-Hosted Sync Hub & Generic HTTP (`http` Backend)

AGY Lens ships with a built-in zero-dependency HTTP blob store (`agy-lens sync-hub`) and supports any 4-endpoint REST server (such as a Cloudflare Worker backed by R2).

## Option A: Built-In `agy-lens sync-hub` (Linux VPS / NAS / Home Server)

1. Generate a strong Bearer token (`>= 16` chars):
   ```bash
   export SYNC_HUB_TOKEN="$(openssl rand -hex 24)"
   ```
2. Start the hub (binds `127.0.0.1:4329` by default):
   ```bash
   agy-lens sync-hub --dir /var/lib/agy-lens-hub --host 127.0.0.1 --port 4329 --token-env SYNC_HUB_TOKEN
   ```
3. Put **Caddy** or **Nginx** in front to terminate HTTPS (AGY Lens requires `https://` for non-loopback endpoints):
   ```caddyfile
   sync.example.com {
     reverse_proxy 127.0.0.1:4329
   }
   ```
4. Connect machines:
   ```bash
   export AGY_SYNC_PASS="your-e2ee-passphrase"
   agy-lens sync configure --type http \
     --url "https://sync.example.com" \
     --token-env SYNC_HUB_TOKEN \
     --passphrase-env AGY_SYNC_PASS \
     --remember-key
   agy-lens sync now
   ```

## Option B: Cloudflare Worker + R2 Serverless Endpoint

Deploy a tiny Worker implementing the 4-endpoint protocol (`GET /v1/health`, `GET /v1/blobs?prefix=&cursor=`, `GET/PUT/DELETE /v1/blobs/<key>`) with an `R2_BUCKET` binding and `SYNC_TOKEN` secret:

```js
export default {
  async fetch(req, env) {
    const auth = req.headers.get('Authorization') || '';
    if (auth !== `Bearer ${env.SYNC_TOKEN}`) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    }
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      return Response.json({ ok: true, version: 2 });
    }
    if (req.method === 'GET' && url.pathname === '/v1/blobs') {
      const prefix = url.searchParams.get('prefix') || undefined;
      const cursor = url.searchParams.get('cursor') || undefined;
      const list = await env.R2_BUCKET.list({ prefix, cursor, limit: 500 });
      return Response.json({
        items: list.objects.map((o) => ({ key: o.key, size: o.size, etag: o.etag, mtimeMs: o.uploaded.getTime() })),
        nextCursor: list.truncated ? list.cursor : null,
      });
    }
    if (url.pathname.startsWith('/v1/blobs/')) {
      const key = decodeURIComponent(url.pathname.slice('/v1/blobs/'.length));
      if (!key || key.includes('..')) return new Response('Bad key', { status: 400 });
      if (req.method === 'GET') {
        const obj = await env.R2_BUCKET.get(key);
        if (!obj) return new Response('Not found', { status: 404 });
        return new Response(obj.body, { headers: { ETag: `"${obj.etag}"` } });
      }
      if (req.method === 'PUT') {
        const onlyIf = {};
        if (req.headers.get('If-None-Match') === '*') onlyIf.etagDoesNotMatch = '*';
        if (req.headers.get('If-Match')) onlyIf.etagMatches = req.headers.get('If-Match').replace(/^"|"$/g, '');
        const put = await env.R2_BUCKET.put(key, req.body, { onlyIf });
        if (!put) return new Response('Precondition failed', { status: 412 });
        return Response.json({ ok: true, etag: put.etag }, { headers: { ETag: `"${put.etag}"` } });
      }
      if (req.method === 'DELETE') {
        await env.R2_BUCKET.delete(key);
        return Response.json({ ok: true });
      }
    }
    return new Response('Not found', { status: 404 });
  },
};
```
