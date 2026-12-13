import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

const env = {
  COMMENTS_TABLES_URL: 'https://stcomments.table.core.windows.net/',
  COMMENTS_SITE_URLS: 'https://jussiroine.com, https://blackhole-dev.azurewebsites.net',
  ALLOWED_HOSTNAMES: 'jussiroine.com,blackhole-dev.azurewebsites.net',
  TURNSTILE_SECRET: '0x4AAAAAAA-secret',
  IP_HASH_KEY: 'k'.repeat(48),
};

describe('loadConfig', () => {
  it('parses a complete environment', () => {
    expect(loadConfig(env)).toEqual({
      ok: true,
      config: {
        tablesUrl: 'https://stcomments.table.core.windows.net',
        siteUrls: ['https://jussiroine.com', 'https://blackhole-dev.azurewebsites.net'],
        allowedHostnames: ['jussiroine.com', 'blackhole-dev.azurewebsites.net'],
        turnstileSecret: '0x4AAAAAAA-secret',
        ipHashKey: 'k'.repeat(48),
        ntfyTopicUrl: '',
        ntfyToken: '',
      },
    });
  });

  it('names missing settings without their values', () => {
    const r = loadConfig({});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors).toEqual([
        'COMMENTS_TABLES_URL: required',
        'COMMENTS_SITE_URLS: required',
        'ALLOWED_HOSTNAMES: required',
        'TURNSTILE_SECRET: required',
        'IP_HASH_KEY: required',
      ]);
    }
  });

  it('treats an unresolved Key Vault reference as unset', () => {
    const ref = '@Microsoft.KeyVault(SecretUri=https://kv-black-editor-abcd.vault.azure.net/secrets/x)';
    const r = loadConfig({ ...env, TURNSTILE_SECRET: ref, NTFY_TOPIC_URL: ref, NTFY_TOKEN: ref });
    expect(r).toEqual({ ok: false, errors: ['TURNSTILE_SECRET: unresolved Key Vault reference'] });
    const ok = loadConfig({ ...env, NTFY_TOPIC_URL: ref, NTFY_TOKEN: ref });
    expect(ok.ok && ok.config.ntfyTopicUrl).toBe('');
  });

  it('rejects http origins, paths and a short hash key', () => {
    const r = loadConfig({
      ...env,
      COMMENTS_SITE_URLS: 'http://jussiroine.com,https://jussiroine.com/blog',
      COMMENTS_TABLES_URL: 'http://x.table.core.windows.net',
      IP_HASH_KEY: 'short',
      NTFY_TOPIC_URL: 'http://ntfy.sh/topic',
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors).toEqual([
        expect.stringMatching(/^COMMENTS_TABLES_URL:/),
        'COMMENTS_SITE_URLS: every entry must be an https origin',
        'IP_HASH_KEY: must be at least 32 characters',
        'NTFY_TOPIC_URL: must be an https URL',
      ]);
      expect(r.errors.join(' ')).not.toContain('short');
    }
  });

  it('allows a localhost site for local development', () => {
    const r = loadConfig({ ...env, COMMENTS_SITE_URLS: 'http://localhost:4321' });
    expect(r.ok && r.config.siteUrls).toEqual(['http://localhost:4321']);
  });
});
