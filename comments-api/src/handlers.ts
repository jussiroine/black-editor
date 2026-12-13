/**
 * The public API, free of the Functions runtime and the Azure SDKs so tests can drive it with fakes.
 * index.ts adapts these to @azure/functions; see shared/comments.ts ("Public API") for the contract.
 */
import { createHash, createHmac } from 'node:crypto';
import {
  LIMITS,
  NOTE_ID_RE,
  NOTIFY_COOLDOWN_MINUTES,
  RATE_LIMITS,
  blockKey,
  newCommentId,
  type CommentEntity,
  type InboxEntity,
  type PublicComment,
  type PublicCommentsResponse,
} from '../../shared/comments';
import { NotesUnavailableError, isOpen, type NoteInfo } from './notes';
import type { Notifier } from './ntfy';
import { scoreComment } from './spam';
import { SITE_RATE_PARTITION, rateWindows, ratePartition, type CommentsStore } from './store';
import type { TurnstileVerifier } from './turnstile';
import { validateSubmission } from './validate';

export const MAX_BODY_BYTES = 16 * 1024;
const DUPLICATE_WINDOW_MS = 24 * 3_600_000;

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface Deps {
  store: CommentsStore;
  notes: { get(noteId: string): Promise<NoteInfo | undefined> };
  verifyTurnstile: TurnstileVerifier;
  /** Undefined when NTFY_TOPIC_URL isn't set. */
  notify?: Notifier;
  ipHashKey: string;
  log: Logger;
  now?: () => Date;
  random?: () => number;
}

/** The parts of an HTTP request the handlers read (an @azure/functions HttpRequest fits). */
export interface ApiRequest {
  params: Record<string, string | undefined>;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface ApiResponse {
  status: number;
  headers?: Record<string, string>;
  jsonBody?: unknown;
}

const NO_STORE = { 'Cache-Control': 'no-store' };

function reply(status: number, jsonBody: unknown, headers: Record<string, string> = NO_STORE): ApiResponse {
  return { status, jsonBody, headers };
}

const RECEIVED = () => reply(202, { status: 'received' });

// ---------------------------------------------------------------------------------------------------
// Client IP
// ---------------------------------------------------------------------------------------------------

/** Drops a port (`1.2.3.4:5678`, `[2001:db8::1]:443`) and brackets. */
function stripPort(value: string): string {
  const v = value.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(v);
  if (bracketed) return bracketed[1] ?? '';
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(v);
  if (v4) return v4[1] ?? '';
  return v;
}

/**
 * `CF-Connecting-IP` (trusted: the Function only accepts Cloudflare's ranges), else the first
 * `X-Forwarded-For` entry. Never stored or logged; only its HMAC is.
 */
export function clientIp(headers: ApiRequest['headers']): string {
  const cf = headers.get('cf-connecting-ip');
  if (cf?.trim()) return stripPort(cf);
  const xff = headers.get('x-forwarded-for');
  const first = xff?.split(',')[0];
  return first ? stripPort(first) : '';
}

export function hashIp(key: string, ip: string): string {
  return createHmac('sha256', key).update(ip || 'unknown').digest('hex');
}

export function bodyHash(body: string): string {
  const normalised = body.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalised).digest('hex');
}

// ---------------------------------------------------------------------------------------------------
// GET /v1/notes/:noteId/comments
// ---------------------------------------------------------------------------------------------------

/** Approved comments, oldest first, each top-level comment followed by the owner's replies to it. */
export function threadComments(entities: readonly CommentEntity[]): PublicComment[] {
  const byTime = [...entities].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.rowKey.localeCompare(b.rowKey),
  );
  const top = byTime.filter((c) => !c.parentId);
  const replies = new Map<string, CommentEntity[]>();
  for (const c of byTime) {
    if (!c.parentId) continue;
    const list = replies.get(c.parentId) ?? [];
    list.push(c);
    replies.set(c.parentId, list);
  }
  const toPublic = (c: CommentEntity): PublicComment => ({
    id: c.rowKey,
    parentId: c.parentId,
    name: c.name,
    isOwner: c.isOwner === true,
    createdAt: c.createdAt,
    body: c.body,
  });
  // A reply whose parent isn't approved (pending, rejected, deleted) is not shown.
  return top.flatMap((c) => [toPublic(c), ...(replies.get(c.rowKey) ?? []).map(toPublic)]);
}

export async function handleGetComments(req: ApiRequest, deps: Deps): Promise<ApiResponse> {
  const noteId = req.params.noteId ?? '';
  if (!NOTE_ID_RE.test(noteId)) return reply(400, { error: 'invalid' });
  const approved = await deps.store.listComments(noteId, 'approved');
  const body: PublicCommentsResponse = { noteId, comments: threadComments(approved) };
  return reply(200, body, {
    'Cache-Control': 'public, max-age=60, s-maxage=60',
    // App Service CORS echoes the request's Origin; caches must keep the prod and dev answers apart.
    Vary: 'Origin',
  });
}

// ---------------------------------------------------------------------------------------------------
// POST /v1/notes/:noteId/comments
// ---------------------------------------------------------------------------------------------------

export async function handlePostComment(req: ApiRequest, deps: Deps): Promise<ApiResponse> {
  const now = (deps.now ?? (() => new Date()))();
  const noteId = req.params.noteId ?? '';
  if (!NOTE_ID_RE.test(noteId)) return reply(400, { error: 'invalid', fields: {} });

  // 1. Size cap, before reading when the client declares a length.
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return reply(413, { error: 'too-large' });
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return reply(413, { error: 'too-large' });

  // 2. JSON. Any content type is accepted, so the site may post text/plain and skip a CORS preflight.
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return reply(400, { error: 'invalid', fields: {} });
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return reply(400, { error: 'invalid', fields: {} });
  }

  // 3. Honeypot.
  const website = (input as { website?: unknown }).website;
  if (website !== undefined && website !== null && String(website).trim() !== '') {
    deps.log.info(`comment dropped (honeypot) note=${noteId}`);
    return RECEIVED();
  }

  // 4. Fields.
  const validation = validateSubmission(input);
  if (!validation.ok) return reply(400, { error: 'invalid', fields: validation.fields });
  const submission = validation.value;

  // 5. Is the note open for comments?
  let note: NoteInfo | undefined;
  try {
    note = await deps.notes.get(noteId);
  } catch (error) {
    if (error instanceof NotesUnavailableError) {
      deps.log.error('comments.json unavailable on every site origin');
      return reply(503, { error: 'unavailable' }, { ...NO_STORE, 'Retry-After': '60' });
    }
    throw error;
  }
  if (!note || !isOpen(note, now)) return reply(403, { error: 'closed' });

  // 6. Turnstile.
  const ip = clientIp(req.headers);
  const challenge = await deps.verifyTurnstile(submission.turnstileToken, ip, noteId);
  if (!challenge.ok) {
    if (challenge.reason === 'unavailable') {
      deps.log.error('Turnstile siteverify unavailable');
      return reply(503, { error: 'unavailable' }, { ...NO_STORE, 'Retry-After': '30' });
    }
    deps.log.info(`comment refused (challenge: ${challenge.reason}) note=${noteId}`);
    return reply(403, { error: 'challenge' });
  }

  // 7. Blocklist: a blocked sender or address is dropped without a word.
  const ipHash = hashIp(deps.ipHashKey, ip);
  const [ipBlocked, emailBlocked, words] = await Promise.all([
    deps.store.isBlocked(blockKey('ip', ipHash)),
    submission.email ? deps.store.isBlocked(blockKey('email', submission.email)) : Promise.resolve(false),
    deps.store.blockedWords(),
  ]);
  if (ipBlocked || emailBlocked) {
    deps.log.info(`comment dropped (blocked ${ipBlocked ? 'sender' : 'email'}) note=${noteId}`);
    return RECEIVED();
  }

  // 8. Rate limits: per sender first, then the site-wide cap (which a limited sender never touches).
  const windows = rateWindows(now);
  const [perTen, perDay] = await Promise.all([
    deps.store.increment(ratePartition(ipHash), windows.tenMinutes),
    deps.store.increment(ratePartition(ipHash), windows.day),
  ]);
  if (perTen > RATE_LIMITS.perIpPer10Min || perDay > RATE_LIMITS.perIpPerDay) {
    deps.log.info(`comment refused (sender rate limit) note=${noteId}`);
    return reply(429, { error: 'rate-limited' }, { ...NO_STORE, 'Retry-After': perDay > RATE_LIMITS.perIpPerDay ? '3600' : '600' });
  }
  const siteDay = await deps.store.increment(SITE_RATE_PARTITION, windows.day);
  if (siteDay > RATE_LIMITS.sitePerDay) {
    deps.log.warn(`comment refused (site-wide daily cap ${RATE_LIMITS.sitePerDay}) note=${noteId}`);
    return reply(429, { error: 'rate-limited' }, { ...NO_STORE, 'Retry-After': '3600' });
  }

  // 9. Duplicate of a comment on this note in the last 24 hours.
  const hash = bodyHash(submission.body);
  const since = new Date(now.getTime() - DUPLICATE_WINDOW_MS).toISOString();
  if (await deps.store.hasDuplicate(noteId, hash, since)) {
    deps.log.info(`comment dropped (duplicate) note=${noteId}`);
    return RECEIVED();
  }

  // 10. Content score.
  const spam = scoreComment({
    name: submission.name,
    email: submission.email,
    body: submission.body,
    blockedWords: words,
  });
  const status = spam.isSpam ? 'spam' : 'pending';

  // 11. Store: the comment, then its Inbox row.
  const createdAt = now.toISOString();
  const comment: CommentEntity = {
    partitionKey: noteId,
    rowKey: newCommentId(now, deps.random),
    status,
    name: submission.name,
    email: submission.email,
    body: submission.body,
    parentId: '',
    isOwner: false,
    noteTitle: note.title,
    notePath: note.path,
    createdAt,
    moderatedAt: '',
    spamScore: spam.score,
    spamReasons: JSON.stringify(spam.reasons),
    ipHash,
    userAgent: (req.headers.get('user-agent') ?? '').slice(0, 200),
    bodyHash: hash,
  };
  // Ids are 6 random base-36 characters per millisecond; on the rare collision, draw again.
  for (let attempt = 1; ; attempt++) {
    try {
      await deps.store.createComment(comment);
      break;
    } catch (error) {
      const conflict = typeof error === 'object' && error !== null && (error as { statusCode?: number }).statusCode === 409;
      if (!conflict || attempt >= 3) throw error;
      comment.rowKey = newCommentId(now, deps.random);
    }
  }
  const id = comment.rowKey;
  const inbox: InboxEntity = {
    partitionKey: status,
    rowKey: id,
    noteId,
    noteTitle: note.title,
    name: submission.name,
    excerpt: Array.from(submission.body).slice(0, LIMITS.excerptMax).join(''),
    createdAt,
    spamScore: spam.score,
  };
  await deps.store.createInbox(inbox);
  deps.log.info(`comment stored id=${id} note=${noteId} status=${status} score=${spam.score}`);

  // 12. ntfy, for the Inbox only, at most once per cooldown. Never fails the request.
  if (status === 'pending' && deps.notify) {
    try {
      if (await deps.store.claimNotify(now, NOTIFY_COOLDOWN_MINUTES * 60_000)) {
        await deps.notify(submission.name, note.title);
      }
    } catch (error) {
      deps.log.warn(`ntfy push failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  return RECEIVED();
}

// ---------------------------------------------------------------------------------------------------
// GET /v1/health
// ---------------------------------------------------------------------------------------------------

/** Which settings are wrong goes to the log at start-up, not to this public endpoint. */
export function handleHealth(commit: string, configOk: boolean): ApiResponse {
  if (!configOk) return reply(503, { ok: false, commit, error: 'config' });
  return reply(200, { ok: true, commit });
}
