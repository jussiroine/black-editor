import { z } from 'zod';

/**
 * Runtime configuration from environment variables (App Service app settings).
 * In production every variable is required and the process exits at startup if
 * one is missing. In dev, `.env.local` is loaded (by tsx --env-file-if-exists,
 * or by loadDotEnvLocal below for the built server) and most values default.
 */

const url = z.url({ protocol: /^https?$/ }).transform((u) => u.replace(/\/+$/, ''));
/** An empty app setting counts as unset (Bicep may write '' for an optional value). */
const optionalUrl = z.preprocess((v) => (v === '' ? undefined : v), url.optional());
const list = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
/** Commit author for publishes (optional; both or neither). Without it GitHub attributes commits to the app. */
const commitAuthor = {
  COMMIT_AUTHOR_NAME: z.string().trim().min(1).optional(),
  COMMIT_AUTHOR_EMAIL: z.email().optional(),
};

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
  /** Optional even in production: unset, /api/comments answers 503 comments-not-configured. */
  COMMENTS_TABLES_URL: optionalUrl,
  ...commitAuthor,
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
  /** Used only together with DEV_AZURE_STORAGE=1; otherwise comments live in memory with sample data. */
  COMMENTS_TABLES_URL: optionalUrl,
  /** Dev only: the signed-in user, since there is no Easy Auth locally. */
  DEV_USER_OID: z.string().min(1).optional(),
  DEV_USER_NAME: z.string().min(1).optional(),
  /** Dev only: a GitHub token used instead of the GitHub App. */
  GITHUB_TOKEN: z.string().min(1).optional(),
  /** Dev only: "1" uses the real storage containers (az login identity) instead of in-memory stores. */
  DEV_AZURE_STORAGE: z.string().optional(),
  ...commitAuthor,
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
  /**
   * Table Storage endpoint of the comments tables (https://<account>.table.core.windows.net). Optional:
   * without it the comment routes answer 503 in production, and use a memory store in dev.
   */
  commentsTablesUrl?: string;
  /** Author and committer of published commits; undefined lets GitHub attribute them to the app. */
  commitAuthor?: { name: string; email: string };
  /** Drafts and images in Azure Storage (always in production; in dev only with DEV_AZURE_STORAGE=1). */
  azureStorage: boolean;
  devUser?: { oid: string; name: string };
  devGitHubToken?: string;
}

export class ConfigError extends Error {}

function describe(error: z.ZodError): string {
  // Names and reasons only: never echo values.
  return error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
}

function author(name: string | undefined, email: string | undefined): Config['commitAuthor'] {
  if (!name && !email) return undefined;
  if (!name || !email) throw new ConfigError('COMMIT_AUTHOR_NAME and COMMIT_AUTHOR_EMAIL must be set together');
  return { name, email };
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
      commentsTablesUrl: e.COMMENTS_TABLES_URL,
      commitAuthor: author(e.COMMIT_AUTHOR_NAME, e.COMMIT_AUTHOR_EMAIL),
      azureStorage: true,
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
    commentsTablesUrl: e.COMMENTS_TABLES_URL,
    commitAuthor: author(e.COMMIT_AUTHOR_NAME, e.COMMIT_AUTHOR_EMAIL),
    azureStorage: e.DEV_AZURE_STORAGE === '1',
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
