import { createMiddleware } from 'hono/factory';
import type { Config } from './config';
import type { Me } from '@shared/types';
import { CSRF_HEADER, CSRF_VALUE } from '@shared/api';

export type AppEnv = { Variables: { user: Me } };

/** Paths that skip authentication. Easy Auth excludes the same path. */
const PUBLIC_PATHS = new Set(['/api/health']);

/** Display name from Easy Auth's base64 X-MS-CLIENT-PRINCIPAL claims, if present. */
function principalName(principal: string | undefined): string | undefined {
  if (!principal) return undefined;
  try {
    const json = JSON.parse(Buffer.from(principal, 'base64').toString('utf8')) as {
      claims?: { typ?: string; val?: string }[];
    };
    return json.claims?.find((c) => c.typ === 'name')?.val || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Authentication. In production, App Service Authentication (Easy Auth) signs
 * the user in and injects X-MS-CLIENT-PRINCIPAL-* headers (stripping any the
 * client sent); the object id must also be on ALLOWED_USER_OIDS (defence in
 * depth). In dev, DEV_USER_OID stands in for the signed-in user.
 */
export function authMiddleware(cfg: Config) {
  const allowed = new Set(cfg.allowedUserOids.map((o) => o.toLowerCase()));
  return createMiddleware<AppEnv>(async (c, next) => {
    if (PUBLIC_PATHS.has(c.req.path)) return next();

    let user: Me | undefined;
    if (cfg.production) {
      const oid = c.req.header('X-MS-CLIENT-PRINCIPAL-ID')?.trim().toLowerCase();
      if (!oid) return c.json({ error: 'unauthenticated' }, 401);
      if (!allowed.has(oid)) return c.json({ error: 'forbidden' }, 403);
      const name =
        principalName(c.req.header('X-MS-CLIENT-PRINCIPAL')) ??
        c.req.header('X-MS-CLIENT-PRINCIPAL-NAME') ??
        oid;
      user = { oid, name };
    } else {
      if (!cfg.devUser) return c.json({ error: 'unauthenticated', message: 'Set DEV_USER_OID in .env.local' }, 401);
      if (!allowed.has(cfg.devUser.oid)) return c.json({ error: 'forbidden' }, 403);
      user = cfg.devUser;
    }
    c.set('user', user);
    return next();
  });
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function originOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return 'invalid';
  }
}

/**
 * CSRF defence for /api: every non-GET request must carry
 * `X-Requested-With: black-editor` (which a cross-site form cannot set, and
 * which forces a CORS preflight we never answer), and its Origin, or Referer
 * when there is no Origin, must be our own origin.
 */
export function csrfMiddleware(cfg: Config) {
  const own = new URL(cfg.publicBaseUrl).origin;
  return createMiddleware(async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    if (c.req.header(CSRF_HEADER) !== CSRF_VALUE) {
      return c.json({ error: 'csrf', message: `Missing ${CSRF_HEADER} header` }, 403);
    }
    const origin = originOf(c.req.header('Origin')) ?? originOf(c.req.header('Referer'));
    if (origin !== undefined) {
      const allowedOrigins = new Set([own]);
      // Dev: the Vite proxy forwards the browser's Host, so the request URL's origin is the page's.
      if (!cfg.production) allowedOrigins.add(new URL(c.req.url).origin);
      if (!allowedOrigins.has(origin)) return c.json({ error: 'csrf', message: 'Cross-origin request' }, 403);
    }
    return next();
  });
}
