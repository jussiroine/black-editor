import { existsSync, readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { TOPICS } from '@vendor/utils/topics';
import { ERR_GITHUB_APP_NOT_CONFIGURED } from '@shared/api';
import type { NoteFileResponse, NotesIndexResponse, PublicConfig } from '@shared/types';
import { authMiddleware, csrfMiddleware, type AppEnv } from './auth';
import { commentRoutes, commentsNotConfigured, type CommentStore } from './comments';
import type { Config } from './config';
import { draftRoutes, type DraftStore } from './drafts';
import { GitHubAppNotConfigured, type GitHubProvider } from './github';
import { fileRoutes } from './files';
import { DEV_IMAGES_PATH, devImageRoutes, imageRoutes, MemoryImageStore, type ImageStore } from './images';
import { NotesIndexCache } from './notes-index';
import { deployRoutes, publishRoutes } from './publish';
import type { SecretStore } from './secrets';
import { setupRoutes } from './setup';

export interface AppDeps {
  cfg: Config;
  secrets: SecretStore;
  github: GitHubProvider;
  drafts: DraftStore;
  images: ImageStore;
  /** Comment moderation; omit when COMMENTS_TABLES_URL is unset (the routes then answer 503). */
  comments?: CommentStore;
  version: string;
  /** Git commit the build came from (dist/build.json, written by CI). */
  commit?: string;
  /** Absolute path of the built SPA (dist/web). Omit to serve no static files. */
  webRoot?: string;
}

function securityHeaders(cfg: Config): Record<string, string> {
  const frames = [cfg.devSiteUrl, cfg.prodSiteUrl].map((u) => new URL(u).origin).join(' ');
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://jussiroineimg.blob.core.windows.net",
    "font-src 'self'",
    "connect-src 'self'",
    `frame-src ${frames}`,
    "worker-src 'self' blob:",
    "form-action 'self' https://github.com",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');
  return {
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    ...(cfg.production ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
  };
}

export function createApp({ cfg, secrets, github, drafts, images, comments, version, commit, webRoot }: AppDeps) {
  const app = new Hono<AppEnv>();
  const headers = securityHeaders(cfg);
  const index = new NotesIndexCache(cfg.branch, cfg);

  app.use('*', async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(headers)) c.res.headers.set(k, v);
  });

  app.onError((err, c) => {
    if (err instanceof GitHubAppNotConfigured) {
      return c.json({ error: ERR_GITHUB_APP_NOT_CONFIGURED, message: err.message }, 503);
    }
    const status = (err as { status?: number }).status;
    console.error(`[api] ${c.req.method} ${c.req.path} failed:`, status ?? '', err.message);
    return c.json({ error: 'internal', message: status ? `Upstream error ${status}` : 'Internal error' }, 500);
  });

  // Health: unauthenticated (Easy Auth excludes it too). Registered before auth.
  app.get('/api/health', (c) => c.json({ ok: true, version, commit: commit ?? null }));

  app.use('*', authMiddleware(cfg));
  app.use('/api/*', csrfMiddleware(cfg));

  app.get('/api/me', (c) => c.json(c.get('user')));

  app.get('/api/config', (c) =>
    c.json<PublicConfig>({
      repo: cfg.repoFullName,
      branch: cfg.branch,
      siteBranchIsProd: cfg.branch === 'master',
      publicBaseUrl: cfg.publicBaseUrl,
      prodSiteUrl: cfg.prodSiteUrl,
      devSiteUrl: cfg.devSiteUrl,
    }),
  );

  app.get('/api/topics', (c) => c.json(TOPICS.map((t) => ({ slug: t.slug, label: t.label }))));

  app.get('/api/notes', async (c) => {
    const idx = await index.get(await github.get());
    c.header('Cache-Control', 'no-store');
    return c.json<NotesIndexResponse>({ headSha: idx.headSha, branch: cfg.branch, notes: idx.notes });
  });

  app.get('/api/notes/:id', async (c) => {
    const id = c.req.param('id');
    const idx = await index.get(await github.get());
    const file = idx.texts.get(id);
    if (!file) return c.json({ error: 'not-found', message: `No note with id ${id}` }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json<NoteFileResponse>({ id, path: file.path, blobSha: file.blobSha, headSha: idx.headSha, text: file.text });
  });

  app.route('/api/drafts', draftRoutes(drafts));
  app.route('/api/images', imageRoutes(images));
  app.route('/api/files', fileRoutes(images));
  if (!cfg.production && images instanceof MemoryImageStore) app.route(DEV_IMAGES_PATH, devImageRoutes(images));
  app.route('/api/publish', publishRoutes({ cfg, github, index, drafts }));
  app.route('/api/deploys', deployRoutes(github, cfg));
  app.route('/api/comments', comments ? commentRoutes(comments) : commentsNotConfigured());

  app.all('/api/*', (c) => c.json({ error: 'not-found' }, 404));

  app.route('/setup/github-app', setupRoutes(cfg, secrets, github));

  if (webRoot && existsSync(webRoot)) {
    const indexHtml = readFileSync(`${webRoot}/index.html`, 'utf8');
    app.use(
      '/assets/*',
      serveStatic({
        root: webRoot,
        onFound: (_path, c) => c.header('Cache-Control', 'public, max-age=31536000, immutable'),
      }),
    );
    // SPA fallback: every other GET that is not /api or /setup gets index.html.
    const spa = (c: Context<AppEnv>) => {
      if (c.req.path.startsWith('/setup/') || c.req.path.startsWith('/.auth/')) return c.notFound();
      c.header('Cache-Control', 'no-cache');
      return c.html(indexHtml);
    };
    app.get('/', spa);
    app.get('/index.html', spa);
    app.use('*', serveStatic({ root: webRoot }));
    app.get('*', spa);
  }

  return app;
}
