/**
 * Comments on jussiroine.com: the contract shared by the public comments API (comments-api/, an Azure
 * Function at https://comments.jussiroine.com) and the editor's moderation page (server/comments.ts,
 * web/src/comments/). The site's comment section (blackhole: src/components/Comments.astro and
 * public/comments.js) speaks the public half of this contract; keep the two in step by hand.
 *
 * Dependency-free on purpose: the Function bundles this file with esbuild, the editor imports it
 * through @shared/comments.
 *
 * Flow: a reader posts a comment (Turnstile, honeypot, rate limits, content score) → it is stored as
 * `pending` (or `spam` when the score is high) with a row in the Inbox table → ntfy pings the owner's
 * phone (not for spam) → the owner approves, rejects, marks spam, replies or blocks in the editor →
 * approved comments are served by the public GET, cached for 60 s by Cloudflare.
 */

// ---------------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------------

/**
 * A note takes new comments for this many days after its `date`; comments stay visible after that.
 * 0 means no limit: every note that allows comments takes them (the setting since December 2026).
 */
export const COMMENTS_OPEN_DAYS = 0;

export const LIMITS = {
  /** Name or nickname: required, shown publicly. */
  nameMin: 1,
  nameMax: 40,
  /** Optional, never shown publicly. */
  emailMax: 254,
  bodyMin: 2,
  bodyMax: 4000,
  /** Owner replies. */
  replyMax: 4000,
  /** Characters of the body kept in an Inbox row. */
  excerptMax: 200,
} as const;

/** Per IP hash, and in total, across all notes. */
export const RATE_LIMITS = {
  perIpPer10Min: 3,
  perIpPerDay: 10,
  sitePerDay: 200,
} as const;

/** Content score at or above which a comment goes to the Likely spam tab instead of the Inbox. */
export const SPAM_THRESHOLD = 5;

/** Spam and rejected comments, and their Inbox rows, are purged after this many days. Guards rate rows after 2. */
export const PURGE_AFTER_DAYS = 30;

/** At most one ntfy push per this many minutes; the editor badge shows the full count. */
export const NOTIFY_COOLDOWN_MINUTES = 10;

/** Turnstile `action` the site's widget sends and the Function requires. `cData` carries the note id. */
export const TURNSTILE_ACTION = 'comment';

// ---------------------------------------------------------------------------------------------------
// Storage (Azure Table Storage, one account, three tables)
// ---------------------------------------------------------------------------------------------------

export const TABLES = { comments: 'Comments', inbox: 'Inbox', guards: 'Guards' } as const;

export const COMMENT_STATUSES = ['pending', 'approved', 'rejected', 'spam'] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

/** Statuses that have an Inbox row (the moderation queue). Approving or rejecting deletes the row. */
export const INBOX_STATUSES = ['pending', 'spam'] as const;
export type InboxStatus = (typeof INBOX_STATUSES)[number];

/**
 * Table `Comments`. partitionKey = note id (the site's entry id, e.g. `rebuilding-my-unifi-network-with-ai`),
 * rowKey = comment id. Every value is a string, number or boolean (Table Storage has no nested types).
 */
export interface CommentEntity {
  partitionKey: string;
  rowKey: string;
  status: CommentStatus;
  name: string;
  /** Empty string when not given. Never leaves the editor. */
  email: string;
  /** Plain text exactly as written (trimmed, CRLF → LF). Rendered as text, never as HTML. */
  body: string;
  /** Comment id this replies to; empty for a top-level comment. Only owner replies have one. */
  parentId: string;
  /** True for the owner's replies, written from the editor. */
  isOwner: boolean;
  /** Note title and path at the time of posting (from the site's /comments.json), for the editor and ntfy. */
  noteTitle: string;
  notePath: string;
  createdAt: string; // ISO 8601, UTC
  moderatedAt: string; // ISO 8601, or empty
  spamScore: number;
  /** JSON array of SpamReason codes. */
  spamReasons: string;
  /** HMAC-SHA256 of the client IP with the IP_HASH_KEY secret, hex. Empty for owner replies. */
  ipHash: string;
  /** First 200 characters of the User-Agent. */
  userAgent: string;
  /**
   * SHA-256 (hex) of the body, lower-cased with whitespace collapsed: the Function drops a second
   * identical comment on the same note within 24 hours. Absent on owner replies.
   */
  bodyHash?: string;
}

/** Table `Inbox`. partitionKey = status (`pending` | `spam`), rowKey = comment id. */
export interface InboxEntity {
  partitionKey: InboxStatus;
  rowKey: string;
  noteId: string;
  noteTitle: string;
  name: string;
  excerpt: string;
  createdAt: string;
  spamScore: number;
}

/**
 * Table `Guards`: rate counters, the blocklist and small state.
 *   rate:   partitionKey `rate:<ipHash>` | `rate:site`, rowKey = window (`m:<yyyymmddhh><m10>` 10-minute, `d:<yyyymmdd>` day),
 *           { count: number }
 *   blocks: partitionKey `block`, rowKey = blockKey(kind, value), { kind, value, label, createdAt }
 *           value: the IP hash, the lower-cased email, or the lower-cased word or phrase.
 *           label: what the editor shows (for an IP block: the commenter's name and date, never an IP).
 *   meta:   partitionKey `meta`, rowKey `ntfy`, { lastSentAt: ISO string }
 */
export const BLOCK_KINDS = ['ip', 'email', 'word'] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];

export function blockKey(kind: BlockKind, value: string): string {
  // Row keys can't contain / \ # ? or control characters.
  return `${kind}:${encodeURIComponent(value.trim().toLowerCase())}`;
}

/**
 * Comment ids sort by time, oldest first: 9 base-36 characters of the millisecond timestamp, a dash and
 * 6 random base-36 characters. Pass `random` in tests.
 */
export function newCommentId(now: Date = new Date(), random: () => number = Math.random): string {
  const time = now.getTime().toString(36).padStart(9, '0');
  let tail = '';
  for (let i = 0; i < 6; i++) tail += Math.floor(random() * 36).toString(36);
  return `${time}-${tail}`;
}

export const COMMENT_ID_RE = /^[0-9a-z]{9}-[0-9a-z]{6}$/;
/** The site's note ids: lower-case slugs. */
export const NOTE_ID_RE = /^[a-z0-9][a-z0-9-]{0,150}$/;

// ---------------------------------------------------------------------------------------------------
// Spam signals (scored in comments-api/src/spam.ts; the editor shows them)
// ---------------------------------------------------------------------------------------------------

export const SPAM_REASONS = {
  'many-links': 'More than two links',
  'link-in-name': 'A link or domain in the name',
  'blocked-word': 'Contains a blocked word',
  'blocked-email': 'Blocked email address',
  'blocked-ip': 'Blocked sender',
  'shouting': 'Mostly capitals',
  'generic': 'Generic one-liner',
  'disposable-email': 'Throwaway email domain',
  'repeated-chars': 'Long runs of one character',
  'html': 'Contains HTML or BBCode',
} as const;
export type SpamReason = keyof typeof SPAM_REASONS;

// ---------------------------------------------------------------------------------------------------
// Public API (comments-api, https://comments.jussiroine.com). CORS: the prod and dev site origins.
// ---------------------------------------------------------------------------------------------------
/*
 *   GET  /v1/notes/:noteId/comments   → PublicCommentsResponse
 *        Approved comments, oldest first, owner replies right after their parent.
 *        Cache-Control: public, max-age=60, s-maxage=60. Unknown note id → 200 with an empty list.
 *
 *   POST /v1/notes/:noteId/comments   CommentSubmission → 202 { status: 'received' }
 *        202 also for a silently dropped comment (honeypot, duplicate, blocked IP or email), so bots learn nothing.
 *        400 { error: 'invalid', fields: { name?, email?, body? } } — messages fit to show beside the field.
 *        403 { error: 'challenge' }  Turnstile failed (wrong action, hostname or note id, expired, reused).
 *        403 { error: 'closed' }     Note unknown, `comments: false`, or older than COMMENTS_OPEN_DAYS (when that is not 0).
 *        429 { error: 'rate-limited' }
 *        413 for a body over 16 KB.
 *        503 { error: 'unavailable' }  The site's /comments.json or Turnstile siteverify can't be reached; try again.
 *
 *   GET  /v1/health                   { ok: true, commit }
 */

export interface PublicComment {
  id: string;
  /** Empty for top-level comments. */
  parentId: string;
  name: string;
  isOwner: boolean;
  createdAt: string;
  body: string;
}

export interface PublicCommentsResponse {
  noteId: string;
  comments: PublicComment[];
}

export interface CommentSubmission {
  name: string;
  /** Optional; empty string or omitted. */
  email?: string;
  body: string;
  /** Turnstile response token (widget action TURNSTILE_ACTION, cData = note id). */
  turnstileToken: string;
  /** Honeypot: a visually hidden field. Must be empty. */
  website?: string;
}

/**
 * The site's /comments.json, built with the site: every note that takes comments now, i.e. `comments`
 * is not false and, unless COMMENTS_OPEN_DAYS is 0, its date is within that many days of the build. The Function loads it (cached
 * 10 minutes) and also checks the date itself, since a quiet site may go weeks between builds.
 */
export interface CommentableNotes {
  generatedAt: string;
  openDays: number;
  notes: { id: string; title: string; path: string; date: string }[];
}

// ---------------------------------------------------------------------------------------------------
// Editor moderation API (black-editor server/comments.ts; Easy Auth, CSRF header on non-GET)
// ---------------------------------------------------------------------------------------------------
/*
 *   GET    /api/comments?status=pending|spam|approved|rejected&cursor=   → ModerationList
 *          pending and spam come from the Inbox table (newest first); approved and rejected from Comments
 *          (newest first, 50 a page).
 *   GET    /api/comments/counts                                         → ModerationCounts
 *   GET    /api/comments/:noteId/:id                                    → ModerationComment (with replies)
 *   POST   /api/comments/:noteId/:id/status   { status }                → ModerationComment
 *   POST   /api/comments/bulk                 { items: CommentRef[], status } → { updated: number }
 *   POST   /api/comments/:noteId/:id/reply    { body }                  → ModerationComment (the reply, approved)
 *   DELETE /api/comments/:noteId/:id                                    → 204 (also deletes its Inbox row and owner replies)
 *   GET    /api/comments/blocks                                         → BlockEntry[]
 *   POST   /api/comments/blocks   { kind: 'ip' | 'email', from: CommentRef } | { kind: 'word', value } → BlockEntry
 *          Blocking from a comment also marks that comment spam.
 *   DELETE /api/comments/blocks/:key                                    → 204
 */

export interface CommentRef {
  noteId: string;
  id: string;
}

export interface ModerationComment {
  noteId: string;
  id: string;
  status: CommentStatus;
  name: string;
  email: string;
  body: string;
  parentId: string;
  isOwner: boolean;
  noteTitle: string;
  notePath: string;
  createdAt: string;
  moderatedAt: string;
  spamScore: number;
  spamReasons: SpamReason[];
  /** True when the sender's IP hash is on the blocklist. The hash itself never leaves the server. */
  senderBlocked: boolean;
  /** Owner replies to this comment. */
  replies?: ModerationComment[];
}

export interface ModerationList {
  status: CommentStatus;
  items: ModerationComment[];
  /** Pass back as `cursor` for the next page; absent on the last page. */
  next?: string;
}

export interface ModerationCounts {
  pending: number;
  spam: number;
}

export interface BlockEntry {
  /**
   * Handle for DELETE /api/comments/blocks/:key (URL-encode it). The Guards row key for email and word
   * blocks; for an IP block `ipref:` and a digest of the row key, since the row key contains the hash.
   */
  key: string;
  kind: BlockKind;
  /** The email or word; for an IP block, the label instead (the hash is never shown). */
  label: string;
  createdAt: string;
}
