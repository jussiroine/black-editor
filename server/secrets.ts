import { randomBytes } from 'node:crypto';
import { DefaultAzureCredential } from '@azure/identity';
import { SecretClient } from '@azure/keyvault-secrets';
import type { Config } from './config';

/** Key Vault secret names. The GitHub App setup flow writes the github-app-* ones. */
export const SECRET = {
  appId: 'github-app-id',
  appSlug: 'github-app-slug',
  privateKey: 'github-app-private-key',
  clientId: 'github-app-client-id',
  clientSecret: 'github-app-client-secret',
  webhookSecret: 'github-app-webhook-secret',
  setupCookieKey: 'setup-cookie-key',
} as const;

export interface SecretStore {
  /** The secret's value, or undefined if it does not exist. */
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
}

const TTL_MS = 5 * 60 * 1000;

/** Wraps a store with a 5-minute in-memory cache (misses included; set() refreshes it). */
export class CachedSecretStore implements SecretStore {
  private cache = new Map<string, { value: string | undefined; expires: number }>();
  constructor(
    private inner: SecretStore,
    private now: () => number = Date.now,
  ) {}

  async get(name: string): Promise<string | undefined> {
    const hit = this.cache.get(name);
    if (hit && hit.expires > this.now()) return hit.value;
    const value = await this.inner.get(name);
    this.cache.set(name, { value, expires: this.now() + TTL_MS });
    return value;
  }

  async set(name: string, value: string): Promise<void> {
    await this.inner.set(name, value);
    this.cache.set(name, { value, expires: this.now() + TTL_MS });
  }
}

export class KeyVaultStore implements SecretStore {
  private client: SecretClient;
  constructor(vaultUrl: string) {
    this.client = new SecretClient(vaultUrl, new DefaultAzureCredential());
  }

  async get(name: string): Promise<string | undefined> {
    try {
      return (await this.client.getSecret(name)).value;
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return undefined;
      throw err;
    }
  }

  async set(name: string, value: string): Promise<void> {
    await this.client.setSecret(name, value);
  }
}

/** Dev without a vault: secrets live only as long as the process. */
export class MemoryStore implements SecretStore {
  private map = new Map<string, string>();
  async get(name: string) {
    return this.map.get(name);
  }
  async set(name: string, value: string) {
    this.map.set(name, value);
  }
}

export function createSecretStore(cfg: Config): SecretStore {
  if (cfg.keyVaultUrl) return new CachedSecretStore(new KeyVaultStore(cfg.keyVaultUrl));
  if (cfg.production) throw new Error('KEY_VAULT_URL is required in production');
  console.warn('[secrets] KEY_VAULT_URL not set: using an in-memory secret store (dev only)');
  return new MemoryStore();
}

/** Get a secret, creating it with a random 32-byte value on first use. */
export async function getOrCreateRandomSecret(store: SecretStore, name: string): Promise<string> {
  const existing = await store.get(name);
  if (existing) return existing;
  const value = randomBytes(32).toString('base64url');
  await store.set(name, value);
  return value;
}
