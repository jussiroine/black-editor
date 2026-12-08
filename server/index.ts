import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import { createApp } from './app';
import { ConfigError, loadConfig, loadDotEnvLocal, type Config } from './config';
import { BlobDraftStore, MemoryDraftStore, type DraftStore } from './drafts';
import { GitHubProvider } from './github';
import { BlobImageStore, MemoryImageStore, type ImageStore } from './images';
import { createSecretStore } from './secrets';

/** Entry point. Bundled to dist/server/index.js; the SPA is served from dist/web next to it. */

function readVersion(): string {
  for (const rel of ['../../package.json', '../package.json']) {
    const p = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(p)) return (JSON.parse(readFileSync(p, 'utf8')) as { version?: string }).version ?? '0.0.0';
  }
  return '0.0.0';
}

/** The commit CI built from, written to dist/build.json at package time. */
function readCommit(): string | undefined {
  const p = fileURLToPath(new URL('../build.json', import.meta.url));
  if (!existsSync(p)) return undefined;
  try {
    return (JSON.parse(readFileSync(p, 'utf8')) as { commit?: string }).commit;
  } catch {
    return undefined;
  }
}

/** Drafts and images in Azure Storage with the managed identity (or az login in dev), else in memory. */
function createStores(cfg: Config): { drafts: DraftStore; images: ImageStore } {
  if (!cfg.azureStorage) return { drafts: new MemoryDraftStore(), images: new MemoryImageStore() };
  const blobs = new BlobServiceClient(cfg.storageAccountUrl, new DefaultAzureCredential());
  return {
    drafts: new BlobDraftStore(blobs.getContainerClient(cfg.draftsContainer)),
    images: new BlobImageStore(blobs.getContainerClient(cfg.imagesContainer), `${cfg.storageAccountUrl}/${cfg.imagesContainer}`),
  };
}

loadDotEnvLocal();

let cfg;
try {
  cfg = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`[config] ${err.message}`);
    process.exit(1);
  }
  throw err;
}

const secrets = createSecretStore(cfg);
const github = new GitHubProvider(cfg, secrets);
const webRoot = fileURLToPath(new URL('../web', import.meta.url));
const { drafts, images } = createStores(cfg);
const app = createApp({ cfg, secrets, github, drafts, images, version: readVersion(), commit: readCommit(), webRoot });

serve({ fetch: app.fetch, port: cfg.port }, (info) => {
  console.log(
    `[black-editor] listening on :${info.port} (${cfg.production ? 'production' : 'development'}, ` +
      `${cfg.repoFullName}@${cfg.branch}, secrets: ${cfg.keyVaultUrl ? 'Key Vault' : 'memory'}, ` +
      `github: ${!cfg.production && cfg.devGitHubToken ? 'GITHUB_TOKEN' : 'GitHub App'}, ` +
      `storage: ${cfg.azureStorage ? 'Azure' : 'memory'})`,
  );
});
