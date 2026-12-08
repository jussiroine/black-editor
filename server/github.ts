import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import type { Config } from './config';
import { SECRET, type SecretStore } from './secrets';

/** Thrown until the GitHub App has been created (KV holds no app id or key). */
export class GitHubAppNotConfigured extends Error {
  constructor(message = 'The GitHub App has not been set up yet') {
    super(message);
  }
}

/** Thrown when the app exists but is not installed on the repo. */
export class GitHubAppNotInstalled extends GitHubAppNotConfigured {
  constructor(repo: string) {
    super(`The GitHub App is not installed on ${repo}`);
  }
}

export interface GitHubClient {
  octokit: Octokit;
  graphql: Octokit['graphql'];
  owner: string;
  repo: string;
}

const USER_AGENT = 'black-editor';
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface GitHubAppCredentials {
  appId: string;
  slug?: string;
  privateKey: string;
}

export async function readAppCredentials(secrets: SecretStore): Promise<GitHubAppCredentials | undefined> {
  const [appId, privateKey, slug] = await Promise.all([
    secrets.get(SECRET.appId),
    secrets.get(SECRET.privateKey),
    secrets.get(SECRET.appSlug),
  ]);
  if (!appId || !privateKey) return undefined;
  return { appId, privateKey, slug };
}

/** Installation id of the app on owner/repo, or undefined if not installed. Uses an app JWT. */
export async function findInstallation(creds: GitHubAppCredentials, owner: string, repo: string) {
  const appOctokit = new Octokit({
    authStrategy: createAppAuth,
    auth: { appId: creds.appId, privateKey: creds.privateKey },
    userAgent: USER_AGENT,
  });
  try {
    const { data } = await appOctokit.rest.apps.getRepoInstallation({ owner, repo });
    return data.id;
  } catch (err) {
    if ((err as { status?: number }).status === 404) return undefined;
    throw err;
  }
}

/**
 * GitHub access for the configured repo: a GitHub App installation token
 * (private key from Key Vault), cached until 5 minutes before it expires.
 * In dev, GITHUB_TOKEN is used directly when set.
 */
export class GitHubProvider {
  private cached?: { client: GitHubClient; expiresAt: number; appId: string };
  private pending?: Promise<GitHubClient>;
  private installationId?: { appId: string; id: number };

  constructor(
    private cfg: Config,
    private secrets: SecretStore,
  ) {}

  async get(): Promise<GitHubClient> {
    if (!this.cfg.production && this.cfg.devGitHubToken) {
      if (!this.cached) {
        this.cached = { client: this.wrap(new Octokit({ auth: this.cfg.devGitHubToken, userAgent: USER_AGENT })), expiresAt: Infinity, appId: 'dev-token' };
      }
      return this.cached.client;
    }
    if (this.cached && this.cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) return this.cached.client;
    this.pending ??= this.mint().finally(() => (this.pending = undefined));
    return this.pending;
  }

  private wrap(octokit: Octokit): GitHubClient {
    return { octokit, graphql: octokit.graphql, owner: this.cfg.owner, repo: this.cfg.repo };
  }

  private async mint(): Promise<GitHubClient> {
    const creds = await readAppCredentials(this.secrets);
    if (!creds) throw new GitHubAppNotConfigured();

    if (this.installationId?.appId !== creds.appId) {
      const id = await findInstallation(creds, this.cfg.owner, this.cfg.repo);
      if (id === undefined) throw new GitHubAppNotInstalled(this.cfg.repoFullName);
      this.installationId = { appId: creds.appId, id };
    }

    const auth = createAppAuth({ appId: creds.appId, privateKey: creds.privateKey });
    const token = await auth({ type: 'installation', installationId: this.installationId.id });
    const octokit = new Octokit({ auth: token.token, userAgent: USER_AGENT });
    const client = this.wrap(octokit);
    this.cached = { client, expiresAt: Date.parse(token.expiresAt), appId: creds.appId };
    return client;
  }

  /** Forget cached tokens (e.g. after the app is created or reinstalled). */
  reset(): void {
    this.cached = undefined;
    this.installationId = undefined;
  }
}
