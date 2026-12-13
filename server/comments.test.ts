import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE } from '@shared/api';
import { blockKey, newCommentId, type BlockEntry, type CommentEntity, type ModerationComment, type ModerationCounts, type ModerationList } from '@shared/comments';
import { createApp } from './app';
import type { AppEnv } from './auth';
import {
  commentRoutes,
  ERR_COMMENTS_NOT_CONFIGURED,
  inboxRow,
  ipBlockLabel,
  ipRef,
  MemoryCommentStore,
  OWNER_FALLBACK_NAME,
  ownerName,
  PAGE_SIZE,
  seedDemoComments,
  TableCommentStore,
  type TableLike,
} from './comments';
import { loadConfig } from './config';
import { MemoryDraftStore } from './drafts';
import type { GitHubProvider } from './github';
import { MemoryImageStore } from './images';

const H = { 'Content-Type': 'application/json', [CSRF_HEADER]: CSRF_VALUE };
const post = (body: unknown) => ({ method: 'POST', headers: H, body: JSON.stringify(body) });
const del = { method: 'DELETE', headers: { [CSRF_HEADER]: CSRF_VALUE } };

const NOTE = 'first-impressions-on-the-macbook-neo';
let seq = 0;

function comment(over: Partial<CommentEntity> = {}): CommentEntity {
  const created = new Date(Date.parse('2026-12-12T10:00:00Z') + seq++ * 60_000);
  return {
    partitionKey: NOTE,
    rowKey: newCommentId(created, () => 0.1),
    status: 'pending',
    name: 'Ann',
    email: 'Ann@Example.com',
    body: 'Hello\nthere',
    parentId: '',
    isOwner: false,
    noteTitle: 'First impressions',
    notePath: '/2026/05/first-impressions-on-the-macbook-neo',
    createdAt: created.toISOString(),
    moderatedAt: '',
    spamScore: 1,
    spamReasons: '["generic","not-a-reason"]',
    ipHash: 'ab'.repeat(32),
    userAgent: 'UA',
    ...over,
  };
}

async function add(store: MemoryCommentStore, over: Partial<CommentEntity> = {}) {
  const c = comment(over);
  await store.putComment(c);
  if (c.status === 'pending' || c.status === 'spam') await store.putInbox(inboxRow(c, c.status));
  return c;
}

function setup(user = { oid: 'me', name: 'Jussi Roine' }) {
  const store = new MemoryCommentStore();
  let t = Date.parse('2026-12-13T08:00:00Z');
  const app = new Hono<AppEnv>()
    .use('*', async (c, next) => {
      c.set('user', user);
      await next();
    })
    .route('/api/comments', commentRoutes(store, () => new Date((t += 1000)), () => 0.5));
  return { app, store };
}

const inboxKeys = (s: MemoryCommentStore) => [...s.inboxRows.keys()].sort();

describe('status changes', () => {
  it('keeps Comments and Inbox consistent through every transition', async () => {
    const { app, store } = setup();
    const c = await add(store);
    const url = `/api/comments/${NOTE}/${c.rowKey}/status`;
    expect(inboxKeys(store)).toEqual([`pending/${c.rowKey}`]);

    let res = await app.request(url, post({ status: 'spam' }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as ModerationComment).status).toBe('spam');
    expect(inboxKeys(store)).toEqual([`spam/${c.rowKey}`]);
    expect(store.comments.get(`${NOTE}/${c.rowKey}`)?.moderatedAt).toBe('2026-12-13T08:00:01.000Z');

    await app.request(url, post({ status: 'pending' }));
    expect(inboxKeys(store)).toEqual([`pending/${c.rowKey}`]);

    await app.request(url, post({ status: 'approved' }));
    expect(inboxKeys(store)).toEqual([]);
    expect(store.comments.get(`${NOTE}/${c.rowKey}`)?.status).toBe('approved');

    await app.request(url, post({ status: 'rejected' }));
    expect(inboxKeys(store)).toEqual([]);
    expect(store.comments.get(`${NOTE}/${c.rowKey}`)?.status).toBe('rejected');
  });

  it('is safe to repeat, and finishes a half-done change', async () => {
    const { app, store } = setup();
    const c = await add(store);
    // A previous approve wrote the comment but failed before deleting the Inbox row.
    await store.patchComment(NOTE, c.rowKey, { status: 'approved', moderatedAt: '2026-12-13T07:00:00.000Z' });
    const res = await app.request(`/api/comments/${NOTE}/${c.rowKey}/status`, post({ status: 'approved' }));
    expect(res.status).toBe(200);
    expect(inboxKeys(store)).toEqual([]);
    expect(store.comments.get(`${NOTE}/${c.rowKey}`)?.moderatedAt).toBe('2026-12-13T07:00:00.000Z');
  });

  it('repairs disagreeing Inbox rows while listing', async () => {
    const { app, store } = setup();
    const ok = await add(store);
    const stale = await add(store);
    await store.patchComment(NOTE, stale.rowKey, { status: 'approved', moderatedAt: 'x' });
    const orphan = comment();
    await store.putInbox(inboxRow(orphan, 'pending'));
    const list = (await (await app.request('/api/comments?status=pending')).json()) as ModerationList;
    expect(list.items.map((i) => i.id)).toEqual([ok.rowKey]);
    expect(inboxKeys(store)).toEqual([`pending/${ok.rowKey}`]);
  });

  it('bulk-updates, skipping missing comments and owner replies', async () => {
    const { app, store } = setup();
    const a = await add(store);
    const b = await add(store);
    const reply = await add(store, { status: 'approved', isOwner: true, parentId: a.rowKey, ipHash: '' });
    const res = await app.request(
      '/api/comments/bulk',
      post({ status: 'rejected', items: [{ noteId: NOTE, id: a.rowKey }, { noteId: NOTE, id: b.rowKey }, { noteId: NOTE, id: reply.rowKey }, { noteId: 'other', id: a.rowKey }] }),
    );
    expect(await res.json()).toEqual({ updated: 2 });
    expect(inboxKeys(store)).toEqual([]);
    expect(store.comments.get(`${NOTE}/${reply.rowKey}`)?.status).toBe('approved');
  });

  it('refuses a status change on an owner reply, unknown comments and bad input', async () => {
    const { app, store } = setup();
    const reply = await add(store, { status: 'approved', isOwner: true, parentId: 'x', ipHash: '' });
    expect((await app.request(`/api/comments/${NOTE}/${reply.rowKey}/status`, post({ status: 'spam' }))).status).toBe(400);
    expect((await app.request(`/api/comments/${NOTE}/${newCommentId()}/status`, post({ status: 'spam' }))).status).toBe(404);
    expect((await app.request(`/api/comments/${NOTE}/nope/status`, post({ status: 'spam' }))).status).toBe(400);
    expect((await app.request(`/api/comments/Bad_Note/${reply.rowKey}/status`, post({ status: 'spam' }))).status).toBe(400);
    expect((await app.request(`/api/comments/${NOTE}/${reply.rowKey}/status`, post({ status: 'gone' }))).status).toBe(400);
    expect((await app.request('/api/comments?status=gone')).status).toBe(400);
    expect((await app.request('/api/comments?status=approved&cursor=../x')).status).toBe(400);
  });
});

describe('lists', () => {
  it('lists the queues newest first, hydrated, with spam reasons and counts', async () => {
    const { app, store } = setup();
    const older = await add(store);
    const newer = await add(store, { partitionKey: 'other-note' });
    await add(store, { status: 'spam', spamReasons: '["many-links"]' });
    const list = (await (await app.request('/api/comments?status=pending')).json()) as ModerationList;
    expect(list.items.map((i) => i.id)).toEqual([newer.rowKey, older.rowKey]);
    expect(list.items[0]).toMatchObject({ noteId: 'other-note', body: 'Hello\nthere', email: 'Ann@Example.com', spamReasons: ['generic'], senderBlocked: false });
    expect(list.items[0]).not.toHaveProperty('ipHash');
    expect(list.next).toBeUndefined();
    const counts = (await (await app.request('/api/comments/counts')).json()) as ModerationCounts;
    expect(counts).toEqual({ pending: 2, spam: 1 });
  });

  it('pages approved comments 50 at a time with owner replies under them', async () => {
    const { app, store } = setup();
    const ids: string[] = [];
    for (let i = 0; i < PAGE_SIZE + 5; i++) ids.push((await add(store, { status: 'approved', partitionKey: i % 2 ? NOTE : 'b-note' })).rowKey);
    const first = ids[0]!;
    await add(store, { status: 'approved', isOwner: true, parentId: first, partitionKey: 'b-note', ipHash: '', body: 'second' });
    await add(store, { status: 'approved', isOwner: true, parentId: first, partitionKey: 'b-note', ipHash: '', body: 'first' }).then(async (r) => {
      // Make "first" the older reply.
      await store.deleteComment('b-note', r.rowKey);
      await store.putComment({ ...r, rowKey: newCommentId(new Date('2026-01-01T00:00:00Z'), () => 0) });
    });

    const p1 = (await (await app.request('/api/comments?status=approved')).json()) as ModerationList;
    expect(p1.items).toHaveLength(PAGE_SIZE);
    expect(p1.items[0]!.id).toBe(ids.at(-1));
    expect(p1.items.every((i) => !i.parentId)).toBe(true);
    expect(p1.next).toBeDefined();

    const p2 = (await (await app.request(`/api/comments?status=approved&cursor=${p1.next}`)).json()) as ModerationList;
    expect(p2.items.map((i) => i.id)).toEqual(ids.slice(0, 5).reverse());
    expect(p2.next).toBeUndefined();
    const withReplies = p2.items.at(-1)!;
    expect(withReplies.replies?.map((r) => r.body)).toEqual(['first', 'second']);
    expect(withReplies.replies?.[0]).toMatchObject({ isOwner: true, parentId: first });
  });

  it('lists rejected comments without replies, and gets one comment with its replies', async () => {
    const { app, store } = setup();
    const r = await add(store, { status: 'rejected' });
    const list = (await (await app.request('/api/comments?status=rejected')).json()) as ModerationList;
    expect(list.items.map((i) => [i.id, i.replies])).toEqual([[r.rowKey, undefined]]);
    const a = await add(store, { status: 'approved' });
    await add(store, { status: 'approved', isOwner: true, parentId: a.rowKey, ipHash: '' });
    const one = (await (await app.request(`/api/comments/${NOTE}/${a.rowKey}`)).json()) as ModerationComment;
    expect(one.replies).toHaveLength(1);
    expect((await app.request(`/api/comments/${NOTE}/${newCommentId()}`)).status).toBe(404);
  });
});

describe('replies', () => {
  it('creates an approved owner reply and approves a pending parent', async () => {
    const { app, store } = setup();
    const c = await add(store);
    const res = await app.request(`/api/comments/${NOTE}/${c.rowKey}/reply`, post({ body: '  Thanks!\r\nSee you.  ' }));
    expect(res.status).toBe(200);
    const reply = (await res.json()) as ModerationComment;
    expect(reply).toMatchObject({
      noteId: NOTE,
      status: 'approved',
      isOwner: true,
      parentId: c.rowKey,
      name: 'Jussi Roine',
      email: '',
      body: 'Thanks!\nSee you.',
      noteTitle: c.noteTitle,
      notePath: c.notePath,
    });
    expect(store.comments.get(`${NOTE}/${reply.id}`)?.ipHash).toBe('');
    expect(store.comments.get(`${NOTE}/${c.rowKey}`)?.status).toBe('approved');
    expect(inboxKeys(store)).toEqual([]);
  });

  it('allows one level only, and checks length and status', async () => {
    const { app, store } = setup();
    const c = await add(store, { status: 'approved' });
    const reply = (await (await app.request(`/api/comments/${NOTE}/${c.rowKey}/reply`, post({ body: 'ok' }))).json()) as ModerationComment;
    expect((await app.request(`/api/comments/${NOTE}/${reply.id}/reply`, post({ body: 'nested' }))).status).toBe(400);
    expect((await app.request(`/api/comments/${NOTE}/${c.rowKey}/reply`, post({ body: '   ' }))).status).toBe(400);
    expect((await app.request(`/api/comments/${NOTE}/${c.rowKey}/reply`, post({ body: 'x'.repeat(4001) }))).status).toBe(400);
    expect((await app.request(`/api/comments/${NOTE}/${c.rowKey}/reply`, post({ body: 'x'.repeat(4000) }))).status).toBe(200);
    const spam = await add(store, { status: 'spam' });
    expect((await app.request(`/api/comments/${NOTE}/${spam.rowKey}/reply`, post({ body: 'hi' }))).status).toBe(400);
    expect((await app.request(`/api/comments/${NOTE}/${newCommentId()}/reply`, post({ body: 'hi' }))).status).toBe(404);
  });

  it('never signs a reply with an address or an object id', () => {
    expect(ownerName('jussi@example.com')).toBe(OWNER_FALLBACK_NAME);
    expect(ownerName('0b7e5c3a-1f2d-4e5f-8a9b-0c1d2e3f4a5b')).toBe(OWNER_FALLBACK_NAME);
    expect(ownerName('me', 'me')).toBe(OWNER_FALLBACK_NAME);
    expect(ownerName(undefined)).toBe(OWNER_FALLBACK_NAME);
    expect(ownerName('Jussi')).toBe('Jussi');
  });
});

describe('delete', () => {
  it('removes the comment, its owner replies and its Inbox row, and is idempotent', async () => {
    const { app, store } = setup();
    const c = await add(store, { status: 'spam' });
    await add(store, { status: 'approved', isOwner: true, parentId: c.rowKey, ipHash: '' });
    const keep = await add(store);
    expect((await app.request(`/api/comments/${NOTE}/${c.rowKey}`, del)).status).toBe(204);
    expect([...store.comments.keys()]).toEqual([`${NOTE}/${keep.rowKey}`]);
    expect(inboxKeys(store)).toEqual([`pending/${keep.rowKey}`]);
    expect((await app.request(`/api/comments/${NOTE}/${c.rowKey}`, del)).status).toBe(204);
  });

  it('still deletes comments on a note whose id is "blocks"', async () => {
    const { app, store } = setup();
    const c = await add(store, { partitionKey: 'blocks' });
    expect((await app.request(`/api/comments/blocks/${c.rowKey}`, del)).status).toBe(204);
    expect(store.comments.size).toBe(0);
  });
});

describe('blocks', () => {
  it('blocks a sender without exposing the hash, marks the comment spam and flags senderBlocked', async () => {
    const { app, store } = setup();
    const c = await add(store, { createdAt: '2026-12-12T10:00:00.000Z' });
    const res = await app.request('/api/comments/blocks', post({ kind: 'ip', from: { noteId: NOTE, id: c.rowKey } }));
    expect(res.status).toBe(200);
    const entry = (await res.json()) as BlockEntry;
    expect(entry).toEqual({ key: ipRef(blockKey('ip', c.ipHash)), kind: 'ip', label: 'Ann, 12 Dec 2026', createdAt: expect.any(String) });
    expect(entry.key).not.toContain(c.ipHash);
    expect(store.comments.get(`${NOTE}/${c.rowKey}`)?.status).toBe('spam');
    expect(inboxKeys(store)).toEqual([`spam/${c.rowKey}`]);

    const list = (await (await app.request('/api/comments/blocks')).json()) as BlockEntry[];
    expect(JSON.stringify(list)).not.toContain(c.ipHash);
    const spam = (await (await app.request('/api/comments?status=spam')).json()) as ModerationList;
    expect(spam.items[0]?.senderBlocked).toBe(true);

    expect((await app.request(`/api/comments/blocks/${encodeURIComponent(entry.key)}`, del)).status).toBe(204);
    expect(store.blockRows.size).toBe(0);
    expect((await app.request(`/api/comments/blocks/${encodeURIComponent(blockKey('ip', c.ipHash))}`, del)).status).toBe(400);
  });

  it('blocks a lower-cased email, refuses one without an email, and blocks words', async () => {
    const { app, store } = setup();
    const c = await add(store);
    const e = (await (await app.request('/api/comments/blocks', post({ kind: 'email', from: { noteId: NOTE, id: c.rowKey } }))).json()) as BlockEntry;
    expect(e).toMatchObject({ kind: 'email', label: 'ann@example.com', key: 'email:ann%40example.com' });
    const none = await add(store, { email: '' });
    expect((await app.request('/api/comments/blocks', post({ kind: 'email', from: { noteId: NOTE, id: none.rowKey } }))).status).toBe(400);
    expect(store.comments.get(`${NOTE}/${none.rowKey}`)?.status).toBe('pending');

    const w = (await (await app.request('/api/comments/blocks', post({ kind: 'word', value: '  Cheap  Pills ' }))).json()) as BlockEntry;
    expect(w).toMatchObject({ kind: 'word', label: 'cheap pills', key: 'word:cheap%20pills' });
    expect((await app.request('/api/comments/blocks', post({ kind: 'word', value: 'x' }))).status).toBe(400);
    expect((await app.request('/api/comments/blocks', post({ kind: 'ip', value: 'x' }))).status).toBe(400);

    expect((await app.request(`/api/comments/blocks/${encodeURIComponent(w.key)}`, del)).status).toBe(204);
    expect((await app.request(`/api/comments/blocks/${encodeURIComponent(e.key)}`, del)).status).toBe(204);
    expect(store.blockRows.size).toBe(0);
    expect((await app.request(`/api/comments/blocks/${encodeURIComponent('nope:x')}`, del)).status).toBe(400);
  });

  it('labels IP blocks with the name and date', () => {
    expect(ipBlockLabel({ name: 'Ann', createdAt: '2026-12-12T23:59:00Z' })).toBe('Ann, 12 Dec 2026');
  });
});

describe('through createApp', () => {
  const cfg = loadConfig({ DEV_USER_OID: 'me' });
  const base = {
    cfg,
    secrets: { get: async () => undefined, set: async () => {} },
    github: {} as GitHubProvider,
    drafts: new MemoryDraftStore(),
    images: new MemoryImageStore(),
    version: 'test',
  };

  it('answers 503 comments-not-configured on every route without a store', async () => {
    const app = createApp(base);
    for (const [path, init] of [
      ['/api/comments/counts', {}],
      ['/api/comments?status=pending', {}],
      ['/api/comments/blocks', post({ kind: 'word', value: 'abc' })],
    ] as const) {
      const res = await app.request(path, init);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: ERR_COMMENTS_NOT_CONFIGURED });
    }
  });

  it('serves the routes, needs the CSRF header, and uses the signed-in name', async () => {
    const store = new MemoryCommentStore();
    const app = createApp({ ...base, comments: store });
    const c = await add(store);
    const noCsrf = await app.request(`/api/comments/${NOTE}/${c.rowKey}/status`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"status":"approved"}' });
    expect(noCsrf.status).toBe(403);
    const reply = (await (await app.request(`/api/comments/${NOTE}/${c.rowKey}/reply`, post({ body: 'Hi' }))).json()) as ModerationComment;
    expect(reply.name).toBe('Developer');
    const res = await app.request('/api/comments/counts');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('reads COMMENTS_TABLES_URL as optional, in production too', () => {
    expect(loadConfig({ DEV_USER_OID: 'me' }).commentsTablesUrl).toBeUndefined();
    expect(loadConfig({ DEV_USER_OID: 'me', COMMENTS_TABLES_URL: 'https://x.table.core.windows.net/' }).commentsTablesUrl).toBe('https://x.table.core.windows.net');
    expect(loadConfig({ DEV_USER_OID: 'me', COMMENTS_TABLES_URL: '' }).commentsTablesUrl).toBeUndefined();
  });
});

describe('dev seed', () => {
  it('fills a consistent store', async () => {
    const { app, store } = setup();
    await seedDemoComments(store, new Date('2026-12-13T08:00:00Z'));
    const counts = (await (await app.request('/api/comments/counts')).json()) as ModerationCounts;
    expect(counts.pending).toBeGreaterThan(0);
    const approved = (await (await app.request('/api/comments?status=approved')).json()) as ModerationList;
    expect(approved.items.some((i) => i.replies?.length)).toBe(true);
  });
});

describe('TableCommentStore', () => {
  /** Records calls; returns canned rows from listEntities and 404 for missing entities. */
  function fakeTable(rows: Record<string, unknown>[] = []) {
    const calls: unknown[][] = [];
    const t = {
      getEntity: async (pk: string, rk: string) => {
        calls.push(['get', pk, rk]);
        const row = rows.find((r) => r.partitionKey === pk && r.rowKey === rk);
        if (!row) throw Object.assign(new Error('ResourceNotFound'), { statusCode: 404 });
        return { ...row, etag: 'W/"x"', timestamp: 'now' };
      },
      listEntities: (o: unknown) => {
        calls.push(['list', o]);
        return (async function* () {
          yield* rows;
        })();
      },
      upsertEntity: async (e: unknown, mode: string) => void calls.push(['upsert', e, mode]),
      updateEntity: async (e: unknown, mode: string) => void calls.push(['update', e, mode]),
      deleteEntity: async (pk: string, rk: string) => {
        calls.push(['delete', pk, rk]);
        throw Object.assign(new Error('ResourceNotFound'), { statusCode: 404 });
      },
    };
    return { calls, table: t as unknown as TableLike };
  }

  it('maps entities, filters with odata, and treats 404 as absent', async () => {
    const c = comment();
    const comments = fakeTable([{ ...c, odataMetadata: 'x' }]);
    const inbox = fakeTable();
    const guards = fakeTable([{ partitionKey: 'block', rowKey: 'ip:ab', kind: 'ip', value: 'ab', label: 'Ann', createdAt: 't' }]);
    const store = new TableCommentStore({ comments: comments.table, inbox: inbox.table, guards: guards.table });

    expect(await store.getComment(NOTE, c.rowKey)).toEqual(c);
    expect(await store.getComment(NOTE, 'missing')).toBeUndefined();
    await store.commentsByStatus('approved');
    expect(comments.calls.at(-1)).toMatchObject(['list', { queryOptions: { filter: "status eq 'approved'" } }]);
    await store.replies("it's", 'p');
    expect(comments.calls.at(-1)).toMatchObject(['list', { queryOptions: { filter: "PartitionKey eq 'it''s' and parentId eq 'p'" } }]);
    await store.patchComment(NOTE, c.rowKey, { status: 'spam', moderatedAt: 'now' });
    expect(comments.calls.at(-1)).toEqual(['update', { partitionKey: NOTE, rowKey: c.rowKey, status: 'spam', moderatedAt: 'now' }, 'Merge']);
    await expect(store.deleteComment(NOTE, c.rowKey)).resolves.toBeUndefined();
    await expect(store.deleteInbox('pending', c.rowKey)).resolves.toBeUndefined();
    await store.inbox('spam');
    expect(inbox.calls.at(-1)).toMatchObject(['list', { queryOptions: { filter: "PartitionKey eq 'spam'" } }]);
    expect(await store.blocks()).toEqual([{ partitionKey: 'block', rowKey: 'ip:ab', kind: 'ip', value: 'ab', label: 'Ann', createdAt: 't' }]);
  });
});
