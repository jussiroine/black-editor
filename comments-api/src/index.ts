/**
 * comments-api entry: registers the functions with the Azure Functions Node.js v4 programming model and
 * wires the real dependencies. Routes have no /api prefix (host.json routePrefix ""). CORS and the
 * Cloudflare-only access restriction are App Service settings (infra/modules/comments.bicep); the
 * platform answers CORS preflight requests before they reach a function.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions';
import { DefaultAzureCredential } from '@azure/identity';
import { loadConfig } from './config';
import {
  handleGetComments,
  handleHealth,
  handlePostComment,
  type ApiRequest,
  type ApiResponse,
  type Deps,
  type Logger,
} from './handlers';
import { NotesSource } from './notes';
import { createNtfyNotifier } from './ntfy';
import { purge } from './purge';
import { TableStore } from './table-store';
import { createTurnstileVerifier } from './turnstile';

/** dist/build.json, written by CI next to the bundle. */
function readCommit(): string {
  try {
    const parsed = JSON.parse(readFileSync(join(__dirname, 'build.json'), 'utf8')) as { commit?: unknown };
    return typeof parsed.commit === 'string' ? parsed.commit : 'unknown';
  } catch {
    return 'dev';
  }
}

const commit = readCommit();
const configResult = loadConfig(process.env);
if (!configResult.ok) {
  // Names of settings only, never values.
  console.error(`comments-api configuration invalid: ${configResult.errors.join('; ')}`);
}

type Shared = Omit<Deps, 'log'>;

const shared: Shared | undefined = configResult.ok
  ? (() => {
      const config = configResult.config;
      const credential = new DefaultAzureCredential();
      return {
        store: new TableStore(config.tablesUrl, credential),
        notes: new NotesSource(config.siteUrls, fetch, Date.now, (origin, error) => {
          console.warn(`comments.json from ${origin} failed: ${error instanceof Error ? error.message : 'unknown'}`);
        }),
        verifyTurnstile: createTurnstileVerifier({
          secret: config.turnstileSecret,
          allowedHostnames: config.allowedHostnames,
        }),
        notify: config.ntfyTopicUrl
          ? createNtfyNotifier({ topicUrl: config.ntfyTopicUrl, token: config.ntfyToken || undefined })
          : undefined,
        ipHashKey: config.ipHashKey,
      };
    })()
  : undefined;

function logger(context: InvocationContext): Logger {
  return {
    info: (m) => context.log(m),
    warn: (m) => context.warn(m),
    error: (m) => context.error(m),
  };
}

const unavailable: HttpResponseInit = {
  status: 503,
  jsonBody: { error: 'unavailable' },
  headers: { 'Cache-Control': 'no-store' },
};

function http(handler: (req: ApiRequest, deps: Deps) => Promise<ApiResponse>) {
  return async (request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
    if (!shared) return unavailable;
    try {
      return await handler(request, { ...shared, log: logger(context) });
    } catch (error) {
      context.error(`unhandled error: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown'}`);
      return { status: 500, jsonBody: { error: 'server' }, headers: { 'Cache-Control': 'no-store' } };
    }
  };
}

app.http('getComments', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'v1/notes/{noteId}/comments',
  handler: http(handleGetComments),
});

app.http('postComment', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'v1/notes/{noteId}/comments',
  handler: http(handlePostComment),
});

app.http('health', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'v1/health',
  handler: async () => handleHealth(commit, configResult.ok),
});

// Nightly at 03:17 UTC.
app.timer('purge', {
  schedule: '0 17 3 * * *',
  handler: async (_timer, context) => {
    if (!shared) {
      context.error('purge skipped: configuration invalid');
      return;
    }
    await purge(shared.store, new Date(), logger(context));
  },
});
