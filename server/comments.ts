import { createHash } from 'node:crypto';
import { odata, type TableClient } from '@azure/data-tables';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  BLOCK_KINDS,
  blockKey,
  COMMENT_ID_RE,
  COMMENT_STATUSES,
  INBOX_STATUSES,
  LIMITS,
  NOTE_ID_RE,
  newCommentId,
  SPAM_REASONS,
  type BlockEntry,
  type BlockKind,
  type CommentEntity,
  type CommentStatus,
  type InboxEntity,
  type InboxStatus,
  type ModerationComment,
  type ModerationCounts,
  type ModerationList,
  type SpamReason,
} from '@shared/comments';
import { ERR_COMMENTS_NOT_CONFIGURED } from '@shared/api';
import type { AppEnv } from './auth';
import { describeIssues } from './drafts';

/**
 * Comment moderation (the editor half of shared/comments.ts). The public comments API (comments-api/,
 * an Azure Function) writes comments as `pending` or `spam`, each with an Inbox row; this module lets
 * the owner approve, reject, mark spam, reply, delete and block.
 *
 * There are no transactions across tables, so every change writes the Comments row first and the
 * Inbox row second, and each step is idempotent: re-running an action finishes a half-done one, and
 * listing the queue repairs Inbox rows that disagree with their comment.
 */

export { ERR_COMMENTS_NOT_CONFIGURED };

/** Approved and rejected lists, and the queues, come in pages of this many top-level comments. */
export const PAGE_SIZE = 50;

/** Name on owner replies when the signed-in user's display name is missing or looks like an address or id. */
export const OWNER_FALLBACK_NAME = 'Jussi Roine';

/** Table `Guards`, partition `block` (see shared/comments.ts). */
export interface BlockEntity {
  partitionKey: 'block';
  rowKey: string;
  kind: BlockKind;
  value: string;
  label: string;
  createdAt: string;
}

/** Storage operations. The moderation rules live in `Moderation`, on top of any store. */
export interface CommentStore {
  getComment(noteId: string, id: string): Promise<CommentEntity | undefined>;
  /** Insert or replace. */
  putComment(c: CommentEntity): Promise<void>;
  /** Merge these fields into an existing row. */
  patchComment(noteId: string, id: string, patch: Pick<CommentEntity, 'status' | 'moderatedAt'>): Promise<void>;
  /** No error when it doesn't exist. */
  deleteComment(noteId: string, id: string): Promise<void>;
  /** Every comment with this status, across notes, in no particular order. */
  commentsByStatus(status: CommentStatus): Promise<CommentEntity[]>;
  /** Comments in one note whose parentId is `parentId` (owner replies). */
  replies(noteId: string, parentId: string): Promise<CommentEntity[]>;

  inbox(status: InboxStatus): Promise<InboxEntity[]>;
  putInbox(row: InboxEntity): Promise<void>;
  /** No error when it doesn't exist. */
  deleteInbox(status: InboxStatus, id: string): Promise<void>;

  blocks(): Promise<BlockEntity[]>;
  putBlock(b: BlockEntity): Promise<void>;
  deleteBlock(key: string): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------------------------------

const ck = (noteId: string, id: string) => `${noteId}/${id}`;

/** Comments in process memory (dev, tests). */
export class MemoryCommentStore implements CommentStore {
  readonly comments = new Map<string, CommentEntity>();
  readonly inboxRows = new Map<string, InboxEntity>();
  readonly blockRows = new Map<string, BlockEntity>();

  async getComment(noteId: string, id: string) {
    const c = this.comments.get(ck(noteId, id));
    return c && { ...c };
  }
  async putComment(c: CommentEntity) {
    this.comments.set(ck(c.partitionKey, c.rowKey), { ...c });
  }
  async patchComment(noteId: string, id: string, patch: Pick<CommentEntity, 'status' | 'moderatedAt'>) {
    const c = this.comments.get(ck(noteId, id));
    if (!c) throw Object.assign(new Error('ResourceNotFound'), { statusCode: 404 });
    Object.assign(c, patch);
  }
  async deleteComment(noteId: string, id: string) {
    this.comments.delete(ck(noteId, id));
  }
  async commentsByStatus(status: CommentStatus) {
    return [...this.comments.values()].filter((c) => c.status === status).map((c) => ({ ...c }));
  }
  async replies(noteId: string, parentId: string) {
    return [...this.comments.values()].filter((c) => c.partitionKey === noteId && c.parentId === parentId).map((c) => ({ ...c }));
  }

  async inbox(status: InboxStatus) {
    return [...this.inboxRows.values()].filter((r) => r.partitionKey === status).map((r) => ({ ...r }));
  }
  async putInbox(row: InboxEntity) {
    this.inboxRows.set(`${row.partitionKey}/${row.rowKey}`, { ...row });
  }
  async deleteInbox(status: InboxStatus, id: string) {
    this.inboxRows.delete(`${status}/${id}`);
  }

  async blocks() {
    return [...this.blockRows.values()].map((b) => ({ ...b }));
  }
  async putBlock(b: BlockEntity) {
    this.blockRows.set(b.rowKey, { ...b });
  }
  async deleteBlock(key: string) {
    this.blockRows.delete(key);
  }
}

/** The TableClient methods the store uses (a fake in tests). */
export type TableLike = Pick<TableClient, 'getEntity' | 'listEntities' | 'upsertEntity' | 'updateEntity' | 'deleteEntity'>;

const isNotFound = (err: unknown) => (err as { statusCode?: number }).statusCode === 404;

async function ignoreNotFound(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

const COMMENT_FIELDS: (keyof CommentEntity)[] = [
  'partitionKey', 'rowKey', 'status', 'name', 'email', 'body', 'parentId', 'isOwner', 'noteTitle', 'notePath',
  'createdAt', 'moderatedAt', 'spamScore', 'spamReasons', 'ipHash', 'userAgent',
];

/** Drop the service's odata.etag and timestamp, and default anything a writer left out. */
function asComment(e: Record<string, unknown>): CommentEntity {
  const s = (k: string) => (typeof e[k] === 'string' ? (e[k] as string) : '');
  return {
    partitionKey: s('partitionKey'),
    rowKey: s('rowKey'),
    status: (COMMENT_STATUSES as readonly string[]).includes(s('status')) ? (s('status') as CommentStatus) : 'pending',
    name: s('name'),
    email: s('email'),
    body: s('body'),
    parentId: s('parentId'),
    isOwner: e.isOwner === true,
    noteTitle: s('noteTitle'),
    notePath: s('notePath'),
    createdAt: s('createdAt'),
    moderatedAt: s('moderatedAt'),
    spamScore: typeof e.spamScore === 'number' ? e.spamScore : 0,
    spamReasons: s('spamReasons') || '[]',
    ipHash: s('ipHash'),
    userAgent: s('userAgent'),
  };
}

function asInbox(e: Record<string, unknown>): InboxEntity {
  const s = (k: string) => (typeof e[k] === 'string' ? (e[k] as string) : '');
  return {
    partitionKey: s('partitionKey') as InboxStatus,
    rowKey: s('rowKey'),
    noteId: s('noteId'),
    noteTitle: s('noteTitle'),
    name: s('name'),
    excerpt: s('excerpt'),
    createdAt: s('createdAt'),
    spamScore: typeof e.spamScore === 'number' ? e.spamScore : 0,
  };
}

async function collect<T>(it: AsyncIterable<Record<string, unknown>>, map: (e: Record<string, unknown>) => T): Promise<T[]> {
  const out: T[] = [];
  for await (const e of it) out.push(map(e));
  return out;
}

/**
 * Azure Table Storage (tables Comments, Inbox and Guards in one account), with the managed identity.
 *
 * Cost: `commentsByStatus` is a filter on a non-key property, so it scans the whole Comments table
 * (every partition) on each call; the approved and rejected tabs page in memory after that. At a blog's
 * volume (hundreds to a few thousand comments, spam and rejected purged after 30 days) that is a few
 * requests of up to 1,000 rows each. If it ever grows, add an index table keyed by status.
 */
export class TableCommentStore implements CommentStore {
  constructor(private t: { comments: TableLike; inbox: TableLike; guards: TableLike }) {}

  async getComment(noteId: string, id: string) {
    try {
      return asComment((await this.t.comments.getEntity(noteId, id)) as Record<string, unknown>);
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
  }
  async putComment(c: CommentEntity) {
    await this.t.comments.upsertEntity({ ...c }, 'Replace');
  }
  async patchComment(noteId: string, id: string, patch: Pick<CommentEntity, 'status' | 'moderatedAt'>) {
    await this.t.comments.updateEntity({ partitionKey: noteId, rowKey: id, ...patch }, 'Merge');
  }
  async deleteComment(noteId: string, id: string) {
    await ignoreNotFound(this.t.comments.deleteEntity(noteId, id));
  }
  async commentsByStatus(status: CommentStatus) {
    const it = this.t.comments.listEntities({ queryOptions: { filter: odata`status eq ${status}`, select: COMMENT_FIELDS } });
    return collect(it, asComment);
  }
  async replies(noteId: string, parentId: string) {
    const it = this.t.comments.listEntities({
      queryOptions: { filter: odata`PartitionKey eq ${noteId} and parentId eq ${parentId}`, select: COMMENT_FIELDS },
    });
    return collect(it, asComment);
  }

  async inbox(status: InboxStatus) {
    return collect(this.t.inbox.listEntities({ queryOptions: { filter: odata`PartitionKey eq ${status}` } }), asInbox);
  }
  async putInbox(row: InboxEntity) {
    await this.t.inbox.upsertEntity({ ...row }, 'Replace');
  }
  async deleteInbox(status: InboxStatus, id: string) {
    await ignoreNotFound(this.t.inbox.deleteEntity(status, id));
  }

  async blocks() {
    const it = this.t.guards.listEntities({ queryOptions: { filter: odata`PartitionKey eq ${'block'}` } });
    return collect(it, (e) => ({
      partitionKey: 'block' as const,
      rowKey: String(e.rowKey),
      kind: (BLOCK_KINDS as readonly string[]).includes(String(e.kind)) ? (e.kind as BlockKind) : 'word',
      value: typeof e.value === 'string' ? e.value : '',
      label: typeof e.label === 'string' ? e.label : '',
      createdAt: typeof e.createdAt === 'string' ? e.createdAt : '',
    }));
  }
  async putBlock(b: BlockEntity) {
    await this.t.guards.upsertEntity({ ...b }, 'Replace');
  }
  async deleteBlock(key: string) {
    await ignoreNotFound(this.t.guards.deleteEntity('block', key));
  }
}

// ---------------------------------------------------------------------------------------------------
// Moderation rules
// ---------------------------------------------------------------------------------------------------

export class ModerationError extends Error {
  constructor(
    public status: 400 | 404,
    public code: 'invalid' | 'not-found',
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new ModerationError(404, 'not-found', 'No such comment');

function parseReasons(json: string): SpamReason[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((r): r is SpamReason => typeof r === 'string' && r in SPAM_REASONS) : [];
  } catch {
    return [];
  }
}

export function toModeration(c: CommentEntity, blockedIps: Set<string>, replies?: CommentEntity[]): ModerationComment {
  const m: ModerationComment = {
    noteId: c.partitionKey,
    id: c.rowKey,
    status: c.status,
    name: c.name,
    email: c.email,
    body: c.body,
    parentId: c.parentId,
    isOwner: c.isOwner,
    noteTitle: c.noteTitle,
    notePath: c.notePath,
    createdAt: c.createdAt,
    moderatedAt: c.moderatedAt,
    spamScore: c.spamScore,
    spamReasons: parseReasons(c.spamReasons),
    senderBlocked: c.ipHash !== '' && blockedIps.has(c.ipHash),
  };
  if (replies) m.replies = replies.sort(oldestFirst).map((r) => toModeration(r, blockedIps));
  return m;
}

const oldestFirst = (a: CommentEntity, b: CommentEntity) => a.rowKey.localeCompare(b.rowKey);
/** Position of a comment in a newest-first list; also the page cursor. Ids are time-sortable. */
const sortKey = (id: string, noteId: string) => `${id}.${noteId}`;
export const CURSOR_RE = /^[0-9a-z]{9}-[0-9a-z]{6}\.[a-z0-9][a-z0-9-]{0,150}$/;

function page<T>(items: T[], key: (t: T) => string, cursor: string | undefined): { items: T[]; next?: string } {
  const sorted = items.map((t) => ({ t, k: key(t) })).sort((a, b) => b.k.localeCompare(a.k));
  const rest = cursor ? sorted.filter((x) => x.k < cursor) : sorted;
  const slice = rest.slice(0, PAGE_SIZE);
  const out: { items: T[]; next?: string } = { items: slice.map((x) => x.t) };
  if (rest.length > PAGE_SIZE) out.next = slice[slice.length - 1]!.k;
  return out;
}

const SHORT_DATE = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

/** What the Blocked tab shows for an IP block: the commenter's name and the comment's date, never the hash. */
export function ipBlockLabel(c: Pick<CommentEntity, 'name' | 'createdAt'>): string {
  const d = new Date(c.createdAt);
  return Number.isNaN(d.getTime()) ? c.name : `${c.name}, ${SHORT_DATE.format(d)}`;
}

export function inboxRow(c: CommentEntity, status: InboxStatus): InboxEntity {
  return {
    partitionKey: status,
    rowKey: c.rowKey,
    noteId: c.partitionKey,
    noteTitle: c.noteTitle,
    name: c.name,
    excerpt: c.body.slice(0, LIMITS.excerptMax),
    createdAt: c.createdAt,
    spamScore: c.spamScore,
  };
}

/** Trim and normalise line endings, as the public API does for comments. */
const cleanText = (s: string) => s.replace(/\r\n?/g, '\n').trim();

/** A display name fit to show publicly on a reply: not an email address, UPN or object id. */
export function ownerName(name: string | undefined, oid?: string): string {
  const n = name?.trim();
  if (!n || n.includes('@') || n === oid || /^[0-9a-f-]{32,36}$/i.test(n)) return OWNER_FALLBACK_NAME;
  return n.slice(0, LIMITS.nameMax);
}

export class Moderation {
  constructor(
    private store: CommentStore,
    private now: () => Date = () => new Date(),
    private random: () => number = Math.random,
  ) {}

  private async blockedIps(): Promise<Set<string>> {
    return new Set((await this.store.blocks()).filter((b) => b.kind === 'ip').map((b) => b.value));
  }

  /** Make the Inbox agree with a comment's status: one row in its queue, or none once moderated. */
  private async syncInbox(c: CommentEntity): Promise<void> {
    for (const q of INBOX_STATUSES) {
      if (q === c.status) await this.store.putInbox(inboxRow(c, q));
      else await this.store.deleteInbox(q, c.rowKey);
    }
  }

  async counts(): Promise<ModerationCounts> {
    const [pending, spam] = await Promise.all([this.store.inbox('pending'), this.store.inbox('spam')]);
    return { pending: pending.length, spam: spam.length };
  }

  async list(status: CommentStatus, cursor?: string): Promise<ModerationList> {
    const blocked = await this.blockedIps();
    if (status === 'pending' || status === 'spam') {
      const rows = page(await this.store.inbox(status), (r) => sortKey(r.rowKey, r.noteId), cursor);
      const hydrated = await Promise.all(
        rows.items.map(async (r) => {
          const c = await this.store.getComment(r.noteId, r.rowKey);
          if (!c) {
            // Left behind by a delete that stopped half way.
            await this.store.deleteInbox(status, r.rowKey);
            return undefined;
          }
          if (c.status !== status) {
            // A status change that wrote the comment but not the Inbox: finish it.
            await this.syncInbox(c);
            return undefined;
          }
          return toModeration(c, blocked);
        }),
      );
      return { status, items: hydrated.filter((x) => x !== undefined), ...(rows.next ? { next: rows.next } : {}) };
    }

    const all = await this.store.commentsByStatus(status);
    const top = all.filter((c) => !c.parentId);
    const replies = new Map<string, CommentEntity[]>();
    if (status === 'approved') {
      for (const r of all.filter((c) => c.parentId)) {
        const k = ck(r.partitionKey, r.parentId);
        replies.set(k, [...(replies.get(k) ?? []), r]);
      }
    }
    const rows = page(top, (c) => sortKey(c.rowKey, c.partitionKey), cursor);
    return {
      status,
      items: rows.items.map((c) => toModeration(c, blocked, status === 'approved' ? (replies.get(ck(c.partitionKey, c.rowKey)) ?? []) : undefined)),
      ...(rows.next ? { next: rows.next } : {}),
    };
  }

  async get(noteId: string, id: string): Promise<ModerationComment> {
    const c = await this.store.getComment(noteId, id);
    if (!c) throw notFound();
    const replies = c.parentId ? undefined : await this.store.replies(noteId, id);
    return toModeration(c, await this.blockedIps(), replies);
  }

  /** Comments row first, then the Inbox. Safe to repeat. */
  async setStatus(noteId: string, id: string, status: CommentStatus): Promise<CommentEntity> {
    const c = await this.store.getComment(noteId, id);
    if (!c) throw notFound();
    if (c.isOwner) throw new ModerationError(400, 'invalid', 'Your own replies are always approved; delete one instead');
    if (c.status !== status) {
      c.status = status;
      c.moderatedAt = this.now().toISOString();
      await this.store.patchComment(noteId, id, { status: c.status, moderatedAt: c.moderatedAt });
    }
    await this.syncInbox(c);
    return c;
  }

  async status(noteId: string, id: string, status: CommentStatus): Promise<ModerationComment> {
    await this.setStatus(noteId, id, status);
    return this.get(noteId, id);
  }

  /** Missing comments and owner replies are skipped; returns how many were updated. */
  async bulk(items: { noteId: string; id: string }[], status: CommentStatus): Promise<number> {
    let updated = 0;
    for (const { noteId, id } of items) {
      try {
        await this.setStatus(noteId, id, status);
        updated++;
      } catch (err) {
        if (!(err instanceof ModerationError)) throw err;
      }
    }
    return updated;
  }

  /** The comment, its owner replies, then its Inbox rows (a leftover Inbox row is cleaned up by `list`). */
  async delete(noteId: string, id: string): Promise<void> {
    for (const r of await this.store.replies(noteId, id)) await this.store.deleteComment(noteId, r.rowKey);
    await this.store.deleteComment(noteId, id);
    for (const q of INBOX_STATUSES) await this.store.deleteInbox(q, id);
  }

  /** An approved owner reply, one level down. Replying to a pending comment approves it first. */
  async reply(noteId: string, id: string, body: string, user: { name?: string; oid?: string }): Promise<ModerationComment> {
    const text = cleanText(body);
    if (!text) throw new ModerationError(400, 'invalid', 'The reply is empty');
    if (text.length > LIMITS.replyMax) throw new ModerationError(400, 'invalid', `The reply is longer than ${LIMITS.replyMax} characters`);
    const parent = await this.store.getComment(noteId, id);
    if (!parent) throw notFound();
    if (parent.isOwner || parent.parentId) throw new ModerationError(400, 'invalid', 'Replies go one level deep: reply to the original comment');
    if (parent.status === 'spam' || parent.status === 'rejected') {
      throw new ModerationError(400, 'invalid', 'Approve the comment before replying to it');
    }
    if (parent.status === 'pending') await this.setStatus(noteId, id, 'approved');

    const now = this.now();
    const reply: CommentEntity = {
      partitionKey: noteId,
      rowKey: newCommentId(now, this.random),
      status: 'approved',
      name: ownerName(user.name, user.oid),
      email: '',
      body: text,
      parentId: id,
      isOwner: true,
      noteTitle: parent.noteTitle,
      notePath: parent.notePath,
      createdAt: now.toISOString(),
      moderatedAt: now.toISOString(),
      spamScore: 0,
      spamReasons: '[]',
      ipHash: '',
      userAgent: '',
    };
    await this.store.putComment(reply);
    return toModeration(reply, new Set());
  }

  async blocks(): Promise<BlockEntry[]> {
    return (await this.store.blocks())
      .map(toBlockEntry)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.label.localeCompare(b.label));
  }

  /** Block a comment's sender (IP hash) or email, and mark the comment spam. */
  async blockFrom(kind: 'ip' | 'email', noteId: string, id: string): Promise<BlockEntry> {
    const c = await this.store.getComment(noteId, id);
    if (!c) throw notFound();
    let block: BlockEntity;
    if (kind === 'ip') {
      if (!c.ipHash) throw new ModerationError(400, 'invalid', 'This comment has no sender to block');
      block = { partitionKey: 'block', rowKey: blockKey('ip', c.ipHash), kind, value: c.ipHash.trim().toLowerCase(), label: ipBlockLabel(c), createdAt: this.now().toISOString() };
    } else {
      const email = c.email.trim().toLowerCase();
      if (!email) throw new ModerationError(400, 'invalid', 'This comment has no email address');
      block = { partitionKey: 'block', rowKey: blockKey('email', email), kind, value: email, label: email, createdAt: this.now().toISOString() };
    }
    await this.store.putBlock(block);
    if (!c.isOwner) await this.setStatus(noteId, id, 'spam');
    return toBlockEntry(block);
  }

  async blockWord(word: string): Promise<BlockEntry> {
    const value = word.trim().toLowerCase().replace(/\s+/g, ' ');
    const block: BlockEntity = { partitionKey: 'block', rowKey: blockKey('word', value), kind: 'word', value, label: value, createdAt: this.now().toISOString() };
    await this.store.putBlock(block);
    return toBlockEntry(block);
  }

  /** `key` is a BlockEntry key: a row key, or an `ipref:` handle for an IP block. */
  async unblock(key: string): Promise<void> {
    if (key.startsWith('ipref:')) {
      const row = (await this.store.blocks()).find((b) => b.kind === 'ip' && ipRef(b.rowKey) === key);
      if (row) await this.store.deleteBlock(row.rowKey);
      return;
    }
    await this.store.deleteBlock(key);
  }
}

/**
 * The handle the editor gets for an IP block. The row key contains the IP hash, which never leaves
 * the server, so the editor gets `ipref:` and a digest of the row key instead.
 */
export const ipRef = (rowKey: string) => `ipref:${createHash('sha256').update(rowKey).digest('hex').slice(0, 24)}`;

function toBlockEntry(b: BlockEntity): BlockEntry {
  if (b.kind === 'ip') return { key: ipRef(b.rowKey), kind: 'ip', label: b.label, createdAt: b.createdAt };
  return { key: b.rowKey, kind: b.kind, label: b.value, createdAt: b.createdAt };
}

// ---------------------------------------------------------------------------------------------------
// Routes: /api/comments (contract in shared/comments.ts)
// ---------------------------------------------------------------------------------------------------

const ref = z.object({ noteId: z.string().regex(NOTE_ID_RE), id: z.string().regex(COMMENT_ID_RE) });
const statusSchema = z.object({ status: z.enum(COMMENT_STATUSES) });
const bulkSchema = z.object({ items: z.array(ref).min(1).max(200), status: z.enum(COMMENT_STATUSES) });
const replySchema = z.object({ body: z.string().max(LIMITS.replyMax * 2) });
const blockSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['ip', 'email']), from: ref }),
  z.object({ kind: z.literal('word'), value: z.string().trim().min(2, 'at least 2 characters').max(100) }),
]);
/** BlockEntry keys: `email:` or `word:` + encodeURIComponent(value) (no / \ # ? or control characters), or `ipref:<digest>`. */
const BLOCK_KEY_RE = /^(?:(?:email|word):[^/\\#?\u0000-\u001f\u007f]{1,1000}|ipref:[0-9a-f]{24})$/;

const badRef = { error: 'invalid', message: 'Invalid note or comment id' } as const;

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<{ ok: true; data: T } | { ok: false; res: Response }> {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, res: c.json({ error: 'invalid', message: describeIssues(parsed.error) }, 400) };
}

const validRef = (noteId: string, id: string) => NOTE_ID_RE.test(noteId) && COMMENT_ID_RE.test(id);

/** /api/comments routes over a store. */
export function commentRoutes(store: CommentStore, now: () => Date = () => new Date(), random: () => number = Math.random) {
  const mod = new Moderation(store, now, random);
  const r = new Hono<AppEnv>();

  r.onError((err, c) => {
    if (err instanceof ModerationError) return c.json({ error: err.code, message: err.message }, err.status);
    throw err;
  });
  r.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'too-large' }, 413) }));
  r.use('*', async (c, next) => {
    await next();
    if (c.req.method === 'GET') c.header('Cache-Control', 'no-store');
  });

  r.get('/', async (c) => {
    const status = c.req.query('status') ?? 'pending';
    const cursor = c.req.query('cursor') || undefined;
    if (!(COMMENT_STATUSES as readonly string[]).includes(status)) return c.json({ error: 'invalid', message: 'Unknown status' }, 400);
    if (cursor && !CURSOR_RE.test(cursor)) return c.json({ error: 'invalid', message: 'Invalid cursor' }, 400);
    return c.json<ModerationList>(await mod.list(status as CommentStatus, cursor));
  });

  r.get('/counts', async (c) => c.json<ModerationCounts>(await mod.counts()));

  r.get('/blocks', async (c) => c.json<BlockEntry[]>(await mod.blocks()));

  r.post('/blocks', async (c) => {
    const b = await body(c, blockSchema);
    if (!b.ok) return b.res;
    const d = b.data;
    const entry = d.kind === 'word' ? await mod.blockWord(d.value) : await mod.blockFrom(d.kind, d.from.noteId, d.from.id);
    return c.json<BlockEntry>(entry);
  });

  r.post('/bulk', async (c) => {
    const b = await body(c, bulkSchema);
    if (!b.ok) return b.res;
    return c.json({ updated: await mod.bulk(b.data.items, b.data.status) });
  });

  r.get('/:noteId/:id', async (c) => {
    const { noteId, id } = c.req.param();
    if (!validRef(noteId, id)) return c.json(badRef, 400);
    return c.json<ModerationComment>(await mod.get(noteId, id));
  });

  r.post('/:noteId/:id/status', async (c) => {
    const { noteId, id } = c.req.param();
    if (!validRef(noteId, id)) return c.json(badRef, 400);
    const b = await body(c, statusSchema);
    if (!b.ok) return b.res;
    return c.json<ModerationComment>(await mod.status(noteId, id, b.data.status));
  });

  r.post('/:noteId/:id/reply', async (c) => {
    const { noteId, id } = c.req.param();
    if (!validRef(noteId, id)) return c.json(badRef, 400);
    const b = await body(c, replySchema);
    if (!b.ok) return b.res;
    const user = c.get('user') as AppEnv['Variables']['user'] | undefined;
    return c.json<ModerationComment>(await mod.reply(noteId, id, b.data.body, { name: user?.name, oid: user?.oid }));
  });

  // One handler for DELETE /blocks/:key and DELETE /:noteId/:id, so a note whose id is `blocks`
  // keeps working: block keys always contain a colon, comment ids never do.
  r.delete('/:a/:b', async (c) => {
    const { a, b } = c.req.param();
    if (a === 'blocks' && b.includes(':')) {
      if (!BLOCK_KEY_RE.test(b)) return c.json({ error: 'invalid', message: 'Invalid block key' }, 400);
      await mod.unblock(b);
      return c.body(null, 204);
    }
    if (!validRef(a, b)) return c.json(badRef, 400);
    await mod.delete(a, b);
    return c.body(null, 204);
  });

  return r;
}

/** Every /api/comments route while COMMENTS_TABLES_URL is unset. */
export function commentsNotConfigured() {
  return new Hono<AppEnv>().all('*', (c) =>
    c.json({ error: ERR_COMMENTS_NOT_CONFIGURED, message: 'Comments are not set up (COMMENTS_TABLES_URL is unset)' }, 503),
  );
}

// ---------------------------------------------------------------------------------------------------
// Dev: a memory store with a few comments to moderate
// ---------------------------------------------------------------------------------------------------

/** Fills a memory store with sample comments (dev server without COMMENTS_TABLES_URL). */
export async function seedDemoComments(store: CommentStore, now: Date = new Date()): Promise<void> {
  let n = 0;
  const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000);
  const notes = {
    macbook: { id: 'first-impressions-on-the-macbook-neo', title: 'First impressions on the MacBook Neo', path: '/2026/05/first-impressions-on-the-macbook-neo' },
    build: { id: 'a-look-at-windows-11-updates-from-microsoft-build-2026', title: 'A look at Windows 11 updates from Microsoft Build 2026', path: '/2026/06/a-look-at-windows-11-updates-from-microsoft-build-2026' },
    podcast: { id: 'and-suddenly-300-podcast-episodes-later', title: 'And suddenly, 300 podcast episodes later', path: '/2025/07/and-suddenly-300-podcast-episodes-later' },
  };
  const add = async (
    note: { id: string; title: string; path: string },
    hoursAgo: number,
    status: CommentStatus,
    name: string,
    body: string,
    extra: Partial<CommentEntity> = {},
  ): Promise<CommentEntity> => {
    const created = at(hoursAgo);
    const c: CommentEntity = {
      partitionKey: note.id,
      rowKey: newCommentId(created, () => ((n++ * 7) % 36) / 36),
      status,
      name,
      email: '',
      body,
      parentId: '',
      isOwner: false,
      noteTitle: note.title,
      notePath: note.path,
      createdAt: created.toISOString(),
      moderatedAt: status === 'pending' || status === 'spam' ? '' : created.toISOString(),
      spamScore: 0,
      spamReasons: '[]',
      ipHash: `${(n + 11).toString(16).padStart(2, '0')}`.repeat(32),
      userAgent: 'Mozilla/5.0',
      ...extra,
    };
    await store.putComment(c);
    if (status === 'pending' || status === 'spam') await store.putInbox(inboxRow(c, status));
    return c;
  };

  await add(notes.macbook, 0.3, 'pending', 'Anna K.', 'Great write-up. How is the battery life with the external display connected?\n\nI am about to order one and that is the deciding factor.', { email: 'anna@example.com' });
  await add(notes.build, 5, 'pending', 'Mikko', 'Do you know if the new recall controls are coming to Windows 10 ESU devices at all?');
  await add(notes.podcast, 30, 'pending', 'Sam', 'Congrats on 300! Been listening since episode 40.', { email: 'sam@example.org' });
  await add(notes.build, 2, 'spam', 'BEST SEO SERVICES', 'GREAT POST!!! visit https://example.net and https://example.net/2 and https://example.net/3', {
    spamScore: 9,
    spamReasons: JSON.stringify(['many-links', 'shouting']),
    email: 'promo@mailinator.com',
  });
  await add(notes.macbook, 50, 'spam', 'Nice', 'Nice post, thanks for sharing.', { spamScore: 5, spamReasons: JSON.stringify(['generic']) });
  const approved = await add(notes.macbook, 72, 'approved', 'Laura', 'Thanks, this was exactly the comparison I was looking for.');
  await store.putComment({
    ...approved,
    rowKey: newCommentId(at(70), () => 0.5),
    name: OWNER_FALLBACK_NAME,
    body: 'Thanks Laura! I will follow up with a longer battery test next month.',
    parentId: approved.rowKey,
    isOwner: true,
    ipHash: '',
    userAgent: '',
    createdAt: at(70).toISOString(),
    moderatedAt: at(70).toISOString(),
  });
  await add(notes.podcast, 200, 'approved', 'Tom', 'Which microphone do you use these days?');
  await add(notes.build, 100, 'rejected', 'Anonymous', 'Off topic: anyone selling a used Surface?');
  const blocked = await add(notes.podcast, 300, 'spam', 'cheap-pills', 'buy now', { spamScore: 8, spamReasons: JSON.stringify(['link-in-name', 'generic']) });
  await store.putBlock({ partitionKey: 'block', rowKey: blockKey('ip', blocked.ipHash), kind: 'ip', value: blocked.ipHash, label: ipBlockLabel(blocked), createdAt: at(299).toISOString() });
  await store.putBlock({ partitionKey: 'block', rowKey: blockKey('word', 'casino'), kind: 'word', value: 'casino', label: 'casino', createdAt: at(400).toISOString() });
}
