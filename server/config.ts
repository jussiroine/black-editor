import { z } from 'zod';

/**
 * Runtime configuration from environment variables (App Service app settings).
 * In production every variable is required and the process exits at startup if
 * one is missing. In dev, `.env.local` is loaded (by tsx --env-file-if-exists,
 * or by loadDotEnvLocal below for the built server) and most values default.
 */

const url = z.url({ protocol: /^https?$/ }).transform((u) => u.replace(/\/+$/, ''));
const list = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));

const prodSchema = z.object({
  NODE_ENV: z.literal('production'),
  PORT: z.coerce.number().int().positive().default(8080),
  PUBLIC_BASE_URL: url,
  KEY_VAULT_URL: url,
  GITHUB_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'expected owner/repo'),
  GITHUB_BRANCH: z.string().min(1),
  DEPLOY_WORKFLOW: z.string().min(1),
  STORAGE_ACCOUNT_URL: url,
  IMAGES_CONTAINER: z.string().min(1),
  DRAFTS_CONTAINER: z.string().min(1),
  ALLOWED_USER_OIDS: list.pipe(z.array(z.string()).min(1, 'at least one object id')),
  DEV_SITE_URL: url,
  PROD_SITE_URL: url,
});

const devSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().positive().default(8080),
  PUBLIC_BASE_URL: url.optional(),
  KEY_VAULT_URL: url.optional(),
  GITHUB_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'expected owner/repo').default('jussiroine/blackhole'),
  GITHUB_BRANCH: z.string().min(1).default('master'),
  DEPLOY_WORKFLOW: z.string().min(1).default('deploy-azure-webapp.yml'),
  STORAGE_ACCOUNT_URL: url.default('https://jussiroineimg.blob.core.windows.net'),
  IMAGES_CONTAINER: z.string().min(1).default('img'),
  DRAFTS_CONTAINER: z.string().min(1).default('editor-drafts'),
  ALLOWED_USER_OIDS: list.optional(),
  DEV_SITE_URL: url.default('https://blackhole-dev.azurewebsites.net'),
  PROD_SITE_URL: url.default('https://jussiroine.com'),
  /** Dev only: the signed-in user, since there is no Easy Auth locally. */
  DEV_USER_OID: z.string().min(1).optional(),
  DEV_USER_NAME: z.string().min(1).optional(),
  /** Dev only: a GitHub token used instead of the GitHub App. */
  GITHUB_TOKEN: z.string().min(1).optional(),
});

export interface Config {
  production: boolean;
  port: number;
  publicBaseUrl: string;
  /** Undefined in dev without a vault: secrets then live in memory. */
  keyVaultUrl?: string;
  owner: string;
  repo: string;
  /** owner/repo */
  repoFullName: string;
  branch: string;
  deployWorkflow: string;
  storageAccountUrl: string;
  imagesContainer: string;
  draftsContainer: string;
  allowedUserOids: string[];
  devSiteUrl: string;
  prodSiteUrl: string;
  devUser?: { oid: string; name: string };
  devGitHubToken?: string;
}

export class ConfigError extends Error {}

function describe(error: z.ZodError): string {
  // Names and reasons only: never echo values.
  return error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  if (env.NODE_ENV === 'production') {
    const r = prodSchema.safeParse(env);
    if (!r.success) throw new ConfigError(`Invalid or missing app settings:\n${describe(r.error)}`);
    const e = r.data;
    const [owner, repo] = e.GITHUB_REPO.split('/') as [string, string];
    return {
      production: true,
      port: e.PORT,
      publicBaseUrl: e.PUBLIC_BASE_URL,
      keyVaultUrl: e.KEY_VAULT_URL,
      owner,
      repo,
      repoFullName: e.GITHUB_REPO,
      branch: e.GITHUB_BRANCH,
      deployWorkflow: e.DEPLOY_WORKFLOW,
      storageAccountUrl: e.STORAGE_ACCOUNT_URL,
      imagesContainer: e.IMAGES_CONTAINER,
      draftsContainer: e.DRAFTS_CONTAINER,
      allowedUserOids: e.ALLOWED_USER_OIDS,
      devSiteUrl: e.DEV_SITE_URL,
      prodSiteUrl: e.PROD_SITE_URL,
    };
  }

  const r = devSchema.safeParse(env);
  if (!r.success) throw new ConfigError(`Invalid dev settings:\n${describe(r.error)}`);
  const e = r.data;
  const [owner, repo] = e.GITHUB_REPO.split('/') as [string, string];
  const devUser = e.DEV_USER_OID
    ? { oid: e.DEV_USER_OID.toLowerCase(), name: e.DEV_USER_NAME ?? 'Developer' }
    : undefined;
  return {
    production: false,
    port: e.PORT,
    publicBaseUrl: e.PUBLIC_BASE_URL ?? `http://localhost:${e.PORT}`,
    keyVaultUrl: e.KEY_VAULT_URL,
    owner,
    repo,
    repoFullName: e.GITHUB_REPO,
    branch: e.GITHUB_BRANCH,
    deployWorkflow: e.DEPLOY_WORKFLOW,
    storageAccountUrl: e.STORAGE_ACCOUNT_URL,
    imagesContainer: e.IMAGES_CONTAINER,
    draftsContainer: e.DRAFTS_CONTAINER,
    allowedUserOids: e.ALLOWED_USER_OIDS ?? (devUser ? [devUser.oid] : []),
    devSiteUrl: e.DEV_SITE_URL,
    prodSiteUrl: e.PROD_SITE_URL,
    devUser,
    devGitHubToken: e.GITHUB_TOKEN,
  };
}

/** Load `.env.local` when not in production (the built server; tsx loads it itself in `npm run dev`). */
export function loadDotEnvLocal(): void {
  if (process.env.NODE_ENV === 'production') return;
  try {
    process.loadEnvFile('.env.local');
  } catch {
    // No .env.local: fine.
  }
}
