/**
 * The Function's environment contract (app settings set by infra/modules/comments.bicep). Validated once
 * at start-up. Errors name the setting, never its value.
 */

export interface Config {
  /** https://<account>.table.core.windows.net */
  tablesUrl: string;
  /** Site origins whose /comments.json lists the notes that take comments, in order of preference. */
  siteUrls: string[];
  /** Host names the Turnstile widget may run on (siteverify `hostname`). */
  allowedHostnames: string[];
  turnstileSecret: string;
  ipHashKey: string;
  /** Full ntfy topic URL; empty: no push notifications. */
  ntfyTopicUrl: string;
  ntfyToken: string;
}

export type ConfigResult = { ok: true; config: Config } | { ok: false; errors: string[] };

type Env = Record<string, string | undefined>;

/**
 * App Service leaves a Key Vault reference it can't resolve (missing secret, no access yet) as the
 * literal `@Microsoft.KeyVault(...)` string. Treat that as unset rather than as a value.
 */
function read(env: Env, name: string): { value: string; unresolved: boolean } {
  const raw = (env[name] ?? '').trim();
  if (raw.startsWith('@Microsoft.KeyVault(')) return { value: '', unresolved: true };
  return { value: raw, unresolved: false };
}

function isLocalHttp(url: URL): boolean {
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

function parseOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && !isLocalHttp(url)) return undefined;
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function loadConfig(env: Env): ConfigResult {
  const errors: string[] = [];
  const required = (name: string): string => {
    const { value, unresolved } = read(env, name);
    if (unresolved) errors.push(`${name}: unresolved Key Vault reference`);
    else if (!value) errors.push(`${name}: required`);
    return value;
  };
  const optional = (name: string): string => read(env, name).value;

  const tablesUrl = required('COMMENTS_TABLES_URL');
  let tablesOrigin = '';
  if (tablesUrl) {
    const origin = parseOrigin(tablesUrl);
    if (!origin) errors.push('COMMENTS_TABLES_URL: must be an https origin, e.g. https://<account>.table.core.windows.net');
    else tablesOrigin = origin;
  }

  const siteUrls: string[] = [];
  for (const item of required('COMMENTS_SITE_URLS').split(',').map((s) => s.trim()).filter(Boolean)) {
    const origin = parseOrigin(item);
    if (!origin) errors.push('COMMENTS_SITE_URLS: every entry must be an https origin');
    else if (!siteUrls.includes(origin)) siteUrls.push(origin);
  }

  const allowedHostnames: string[] = [];
  for (const item of required('ALLOWED_HOSTNAMES').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (!HOSTNAME_RE.test(item)) errors.push('ALLOWED_HOSTNAMES: every entry must be a host name');
    else if (!allowedHostnames.includes(item)) allowedHostnames.push(item);
  }

  const turnstileSecret = required('TURNSTILE_SECRET');
  const ipHashKey = required('IP_HASH_KEY');
  if (ipHashKey && ipHashKey.length < 32) errors.push('IP_HASH_KEY: must be at least 32 characters');

  const ntfyTopicUrl = optional('NTFY_TOPIC_URL');
  if (ntfyTopicUrl) {
    try {
      if (new URL(ntfyTopicUrl).protocol !== 'https:') errors.push('NTFY_TOPIC_URL: must be an https URL');
    } catch {
      errors.push('NTFY_TOPIC_URL: must be an https URL');
    }
  }
  const ntfyToken = optional('NTFY_TOKEN');

  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  return {
    ok: true,
    config: {
      tablesUrl: tablesOrigin,
      siteUrls,
      allowedHostnames,
      turnstileSecret,
      ipHashKey,
      ntfyTopicUrl,
      ntfyToken,
    },
  };
}
