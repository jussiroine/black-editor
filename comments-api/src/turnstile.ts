/** Cloudflare Turnstile server-side validation (siteverify). */
import { randomUUID } from 'node:crypto';
import { TURNSTILE_ACTION } from '../../shared/comments';
import type { FetchLike } from './notes';

export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5_000;

export type TurnstileResult =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'failed' | 'action' | 'hostname' | 'cdata' }
  /** siteverify could not be reached (network, timeout, 5xx). */
  | { ok: false; reason: 'unavailable' };

interface SiteverifyResponse {
  success?: boolean;
  action?: string;
  hostname?: string;
  cdata?: string;
  'error-codes'?: string[];
}

export interface TurnstileOptions {
  secret: string;
  allowedHostnames: readonly string[];
  fetchImpl?: FetchLike;
}

export type TurnstileVerifier = (token: string, remoteIp: string, noteId: string) => Promise<TurnstileResult>;

export function createTurnstileVerifier(options: TurnstileOptions): TurnstileVerifier {
  const fetchImpl = options.fetchImpl ?? fetch;
  const hostnames = new Set(options.allowedHostnames.map((h) => h.toLowerCase()));

  return async (token, remoteIp, noteId) => {
    if (!token) return { ok: false, reason: 'missing' };
    // One key for the request and its retry: siteverify answers a retried key with the first result
    // instead of rejecting the token as already used.
    const body = JSON.stringify({
      secret: options.secret,
      response: token,
      ...(remoteIp ? { remoteip: remoteIp } : {}),
      idempotency_key: randomUUID(),
    });

    let data: SiteverifyResponse | undefined;
    for (let attempt = 0; attempt < 2 && !data; attempt++) {
      try {
        const res = await fetchImpl(SITEVERIFY_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (res.status >= 500) continue;
        data = (await res.json()) as SiteverifyResponse;
      } catch {
        // Network error or timeout: retry once with the same idempotency key.
      }
    }
    if (!data) return { ok: false, reason: 'unavailable' };

    if (data.success !== true) return { ok: false, reason: 'failed' };
    if (data.action !== TURNSTILE_ACTION) return { ok: false, reason: 'action' };
    if (!data.hostname || !hostnames.has(data.hostname.toLowerCase())) return { ok: false, reason: 'hostname' };
    if (data.cdata !== noteId) return { ok: false, reason: 'cdata' };
    return { ok: true };
  };
}
