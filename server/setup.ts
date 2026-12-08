import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import type { AppEnv } from './auth';
import type { Config } from './config';
import { findInstallation, readAppCredentials, type GitHubProvider } from './github';
import { SECRET, getOrCreateRandomSecret, type SecretStore } from './secrets';

/**
 * GitHub App manifest flow: GET /setup/github-app creates the app in one click
 * (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest),
 * the callback stores its credentials in Key Vault and sends you on to install it.
 * The private key and secrets are never logged or returned.
 */

const STATE_COOKIE = 'be_setup_state';
const BASE = '/setup/github-app';

export const APP_NAME = 'black-editor-jussiroine';

export function buildManifest(publicBaseUrl: string) {
  return {
    name: APP_NAME,
    url: publicBaseUrl,
    redirect_url: `${publicBaseUrl}${BASE}/callback`,
    public: false,
    hook_attributes: { url: `${publicBaseUrl}/api/github/webhook`, active: false },
    default_permissions: { contents: 'write', actions: 'write', metadata: 'read' },
    default_events: [] as string[],
  };
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Black Editor</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#fff,#121314);--text:light-dark(#18191B,#E9EAEC);--text-2:light-dark(#565A61,#A6AAB1);--rule:light-dark(#E5E6E9,#2A2C30);--accent:light-dark(#1756C9,#86AEFF)}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
main{max-width:640px;margin:48px auto;padding:0 24px}h1{font-size:24px;margin:0 0 16px}
p{color:var(--text-2)}a{color:var(--accent)}code{font-size:14px}
button{font:inherit;padding:8px 16px;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:var(--bg);cursor:pointer}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;border-top:1px solid var(--rule);padding-top:16px}dt{color:var(--text-2)}dd{margin:0}
</style></head><body><main><h1>${esc(title)}</h1>${body}<p><a href="/">Back to the editor</a></p></main></body></html>`;
}

export function setupRoutes(cfg: Config, secrets: SecretStore, github: GitHubProvider) {
  const app = new Hono<AppEnv>();
  const cookieKey = () => getOrCreateRandomSecret(secrets, SECRET.setupCookieKey);
  const cookieOpts = { httpOnly: true, secure: cfg.production, sameSite: 'Lax', path: BASE, maxAge: 600 } as const;

  app.get('/', async (c) => {
    const creds = await readAppCredentials(secrets);
    if (creds) {
      const slug = creds.slug ?? '(unknown)';
      let installed: string;
      try {
        installed = (await findInstallation(creds, cfg.owner, cfg.repo)) !== undefined ? 'yes' : 'no';
      } catch (err) {
        console.error('[setup] installation check failed:', (err as { status?: number }).status ?? (err as Error).name);
        installed = 'unknown (check failed)';
      }
      const links = creds.slug
        ? `<p><a href="https://github.com/apps/${esc(creds.slug)}/installations/new">Install or configure the app on ${esc(cfg.repoFullName)}</a> · <a href="https://github.com/settings/apps/${esc(creds.slug)}">App settings</a></p>`
        : '';
      return c.html(
        page(
          'GitHub App',
          `<p>The GitHub App is set up.</p><dl><dt>App</dt><dd><code>${esc(slug)}</code> (id ${esc(creds.appId)})</dd><dt>Repository</dt><dd><code>${esc(cfg.repoFullName)}</code></dd><dt>Installed</dt><dd>${esc(installed)}</dd></dl>${links}`,
        ),
      );
    }

    const state = randomBytes(24).toString('base64url');
    await setSignedCookie(c, STATE_COOKIE, state, await cookieKey(), cookieOpts);
    const manifest = JSON.stringify(buildManifest(cfg.publicBaseUrl));
    return c.html(
      page(
        'Create the GitHub App',
        `<p>This creates a private GitHub App <code>${APP_NAME}</code> with Contents (write), Actions (write) and Metadata (read) permissions. Its credentials are stored in Key Vault, then you install it on <code>${esc(cfg.repoFullName)}</code> only.</p>
<form method="post" action="https://github.com/settings/apps/new?state=${esc(state)}">
<input type="hidden" name="manifest" value="${esc(manifest)}">
<button type="submit">Create GitHub App</button>
</form>`,
      ),
    );
  });

  app.get('/callback', async (c) => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    const expected = await getSignedCookie(c, await cookieKey(), STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, cookieOpts);
    if (
      !code || !/^[\w-]+$/.test(code) || !state || !expected ||
      state.length !== expected.length ||
      !timingSafeEqual(Buffer.from(state), Buffer.from(expected))
    ) {
      return c.html(page('Setup failed', `<p>The setup state did not match. <a href="${BASE}">Start again</a>.</p>`), 400);
    }
    if (await readAppCredentials(secrets)) {
      return c.html(page('Already set up', `<p>A GitHub App is already configured. <a href="${BASE}">See its status</a>.</p>`), 409);
    }

    const res = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, {
      method: 'POST',
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'black-editor' },
    });
    if (!res.ok) {
      console.error(`[setup] manifest conversion failed: HTTP ${res.status}`);
      return c.html(page('Setup failed', `<p>GitHub refused the manifest code (HTTP ${res.status}). <a href="${BASE}">Start again</a>.</p>`), 502);
    }
    const app = (await res.json()) as {
      id: number; slug: string; pem: string; client_id: string; client_secret: string; webhook_secret: string | null;
    };

    // The private key last, so readAppCredentials only sees a complete set.
    await secrets.set(SECRET.appSlug, app.slug);
    await secrets.set(SECRET.clientId, app.client_id);
    await secrets.set(SECRET.clientSecret, app.client_secret);
    if (app.webhook_secret) await secrets.set(SECRET.webhookSecret, app.webhook_secret);
    await secrets.set(SECRET.privateKey, app.pem);
    await secrets.set(SECRET.appId, String(app.id));
    github.reset();
    console.log(`[setup] GitHub App ${app.slug} (id ${app.id}) created and stored in Key Vault`);

    return c.redirect(`https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new`, 302);
  });

  return app;
}
