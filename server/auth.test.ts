import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { authMiddleware, csrfMiddleware, type AppEnv } from './auth';
import { loadConfig, type Config } from './config';

const prodEnv = {
  NODE_ENV: 'production',
  PUBLIC_BASE_URL: 'https://editor.example.com',
  KEY_VAULT_URL: 'https://kv-test.vault.azure.net/',
  GITHUB_REPO: 'owner/repo',
  GITHUB_BRANCH: 'master',
  DEPLOY_WORKFLOW: 'deploy.yml',
  STORAGE_ACCOUNT_URL: 'https://acct.blob.core.windows.net',
  IMAGES_CONTAINER: 'img',
  DRAFTS_CONTAINER: 'editor-drafts',
  ALLOWED_USER_OIDS: 'AAAA-1111, bbbb-2222',
  DEV_SITE_URL: 'https://dev.example.com',
  PROD_SITE_URL: 'https://example.com',
};

function app(cfg: Config) {
  const a = new Hono<AppEnv>();
  a.get('/api/health', (c) => c.json({ ok: true }));
  a.use('*', authMiddleware(cfg));
  a.use('/api/*', csrfMiddleware(cfg));
  a.get('/api/me', (c) => c.json(c.get('user')));
  a.post('/api/thing', (c) => c.json({ done: true }));
  return a;
}

describe('config', () => {
  it('fails fast in production when settings are missing', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/KEY_VAULT_URL/);
  });
  it('parses production settings and lower-cases the allowlist', () => {
    const cfg = loadConfig(prodEnv);
    expect(cfg.allowedUserOids).toEqual(['aaaa-1111', 'bbbb-2222']);
    expect(cfg.keyVaultUrl).toBe('https://kv-test.vault.azure.net');
    expect([cfg.owner, cfg.repo]).toEqual(['owner', 'repo']);
  });
  it('defaults in dev and allows DEV_USER_OID', () => {
    const cfg = loadConfig({ DEV_USER_OID: 'X' });
    expect(cfg.production).toBe(false);
    expect(cfg.allowedUserOids).toEqual(['x']);
    expect(cfg.repoFullName).toBe('jussiroine/blackhole');
    expect(cfg.azureStorage).toBe(false);
    expect(cfg.commitAuthor).toBeUndefined();
  });
  it('uses Azure Storage in production, and in dev only with DEV_AZURE_STORAGE=1', () => {
    expect(loadConfig(prodEnv).azureStorage).toBe(true);
    expect(loadConfig({ DEV_AZURE_STORAGE: '1' }).azureStorage).toBe(true);
  });
  it('takes the commit author as a pair', () => {
    const author = { COMMIT_AUTHOR_NAME: 'Jussi Roine', COMMIT_AUTHOR_EMAIL: '1768944+jussiroine@users.noreply.github.com' };
    expect(loadConfig({ ...prodEnv, ...author }).commitAuthor).toEqual({ name: 'Jussi Roine', email: author.COMMIT_AUTHOR_EMAIL });
    expect(() => loadConfig({ ...prodEnv, COMMIT_AUTHOR_NAME: 'Jussi Roine' })).toThrow(/COMMIT_AUTHOR_EMAIL/);
    expect(() => loadConfig({ COMMIT_AUTHOR_EMAIL: 'x@example.com' })).toThrow(/COMMIT_AUTHOR_NAME/);
    expect(() => loadConfig({ ...prodEnv, ...author, COMMIT_AUTHOR_EMAIL: 'not-an-email' })).toThrow(/COMMIT_AUTHOR_EMAIL/);
  });
});

describe('auth (production)', () => {
  const a = app(loadConfig(prodEnv));

  it('lets /api/health through without a principal', async () => {
    expect((await a.request('/api/health')).status).toBe(200);
  });
  it('401s without the principal header', async () => {
    expect((await a.request('/api/me')).status).toBe(401);
    expect((await a.request('/')).status).toBe(401);
  });
  it('403s an object id not on the allowlist', async () => {
    const res = await a.request('/api/me', { headers: { 'X-MS-CLIENT-PRINCIPAL-ID': 'cccc-3333' } });
    expect(res.status).toBe(403);
  });
  it('accepts an allowed object id (case-insensitive) and reads the name claim', async () => {
    const principal = Buffer.from(JSON.stringify({ claims: [{ typ: 'name', val: 'Jussi' }] })).toString('base64');
    const res = await a.request('/api/me', {
      headers: { 'X-MS-CLIENT-PRINCIPAL-ID': 'AAAA-1111', 'X-MS-CLIENT-PRINCIPAL': principal },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ oid: 'aaaa-1111', name: 'Jussi' });
  });
});

describe('auth (dev)', () => {
  it('uses DEV_USER_OID', async () => {
    const res = await app(loadConfig({ DEV_USER_OID: 'dev-1', DEV_USER_NAME: 'Dev' })).request('/api/me');
    expect(await res.json()).toEqual({ oid: 'dev-1', name: 'Dev' });
  });
  it('401s without DEV_USER_OID', async () => {
    expect((await app(loadConfig({})).request('/api/me')).status).toBe(401);
  });
});

describe('csrf', () => {
  const a = app(loadConfig(prodEnv));
  const user = { 'X-MS-CLIENT-PRINCIPAL-ID': 'aaaa-1111' };
  const post = (headers: Record<string, string>) =>
    a.request('https://editor.example.com/api/thing', { method: 'POST', headers: { ...user, ...headers } });

  it('rejects a POST without X-Requested-With', async () => {
    expect((await post({ Origin: 'https://editor.example.com' })).status).toBe(403);
  });
  it('rejects a cross-origin POST', async () => {
    expect((await post({ 'X-Requested-With': 'black-editor', Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ 'X-Requested-With': 'black-editor', Origin: 'null' })).status).toBe(403);
    expect((await post({ 'X-Requested-With': 'black-editor', Referer: 'https://evil.example/x' })).status).toBe(403);
  });
  it('accepts a same-origin POST with the header', async () => {
    expect((await post({ 'X-Requested-With': 'black-editor', Origin: 'https://editor.example.com' })).status).toBe(200);
    expect((await post({ 'X-Requested-With': 'black-editor', Referer: 'https://editor.example.com/notes/x' })).status).toBe(200);
    expect((await post({ 'X-Requested-With': 'black-editor' })).status).toBe(200);
  });
  it('does not check GETs', async () => {
    expect((await a.request('/api/me', { headers: { ...user, Origin: 'https://evil.example' } })).status).toBe(200);
  });
});
