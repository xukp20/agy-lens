/**
 * Factory creating the concrete SyncBlobStore adapter from config + auth.
 */
import { SyncStoreError } from './sync_store.mjs';
import { createFsBlobStore } from './sync_store_fs.mjs';
import { createGitHubBlobStore } from './sync_store_github.mjs';
import { createS3BlobStore } from './sync_store_s3.mjs';
import { createWebDavBlobStore } from './sync_store_webdav.mjs';
import { createHttpBlobStore } from './sync_store_http.mjs';

export const VALID_STORE_TYPES = Object.freeze(['fs', 'github', 's3', 'webdav', 'http']);

export function createBlobStore(storeConfig, storeAuth = {}) {
  const type = String(storeConfig?.type || '').trim().toLowerCase();
  if (type === 'fs') return createFsBlobStore(storeConfig);
  if (type === 'github') return createGitHubBlobStore(storeConfig, storeAuth);
  if (type === 's3') return createS3BlobStore(storeConfig, storeAuth);
  if (type === 'webdav') return createWebDavBlobStore(storeConfig, storeAuth);
  if (type === 'http') return createHttpBlobStore(storeConfig, storeAuth);
  throw new SyncStoreError(`Unsupported sync store type: "${type}"`, { code: 'INVALID_STORE_TYPE' });
}
