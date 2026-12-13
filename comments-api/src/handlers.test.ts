import { beforeEach, describe, expect, it, vi } from 'vitest';
import { blockKey, COMMENT_ID_RE, newCommentId, RATE_LIMITS, type CommentEntity } from '../../shared/comments';
import {
  bodyHash,
  clientIp,
  handleGetComments,
  handleHealth,
  handlePostComment,
  hashIp,
  MAX_BODY_BYTES,
  type ApiRequest,
  type Deps,
} from './handlers';
import { NotesUnavailableError, type NoteInfo } from './notes';
import { rateWindows, ratePartition, SITE_RATE_PARTITION } from './store';
import { MemoryStore } from './testing/memory-store';
import type { TurnstileResult } from './turnstile';

const NOW = new Date('2026-12-13T12:34:56.000Z');
const KEY = 'test-ip-hash-key-0123456789abcdef0123';
const IP = '203.0.113.7';
const NOTE: NoteInfo = { id: 'my-note', title: 'My note', path: '/2026/12/my-note', date: '2026-12-01' };

function headers(values: Record<string, string>): ApiRequest['headers'] {
  const lower = Object.fromEntries(Object.entries(values).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => lower[name.toLowerCase()] ?? null };
}

function request(body: unknown, opts: { noteId?: string; headers?: Record<string, string> } = {}): ApiRequest {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    params: { noteId: opts.noteId ?? NOTE.id },
    headers: headers({ 'cf-connecting-ip': IP, 'user-agent': 'Vitest', ...opts.headers }),
    text: async () => text,
  };
}

const valid = { name: 'Matti', email: 'matti@example.fi', body: 'Useful, thanks. One question about PIM.', turnstileToken: 'tok' };

let store: MemoryStore;
let notes: Map<string, NoteInfo>;
let turnstile: ReturnType<typeof vi.fn<(t: string, ip: string, noteId: string) => Promise<TurnstileResult>>>;
let notify: ReturnType<typeof vi.fn<(name: string, title: string) => Promise<void>>>;
type LogFn = (message: string) => void;
let log: { info: ReturnType<typeof vi.fn<LogFn>>; warn: ReturnType<typeof vi.fn<LogFn>>; error: ReturnType<typeof vi.fn<LogFn>> };
let deps: Deps;

beforeEach(() => {
  store = new MemoryStore();
  store.clock = () => NOW;
  notes = new Map([[NOTE.id, NOTE]]);
  turnstile = vi.fn(async () => ({ ok: true }) as TurnstileResult);
  notify = vi.fn(async () => {});
  log = { info: vi.fn<LogFn>(), warn: vi.fn<LogFn>(), error: vi.fn<LogFn>() };
  deps = {
    store,
    notes: { get: async (id) => notes.get(id) },
    verifyTurnstile: turnstile,
    notify,
    ipHashKey: KEY,
    log,
    now: () => NOW,
    random: (() => {
      let n = 0;
      return () => (n++ % 36) / 36;
    })(),
  };
});

const stored = () => [...store.comments.values()];

describe('clientIp', () => {
  it('prefers CF-Connecting-IP', () => {
    expect(clientIp(headers({ 'cf-connecting-ip': '198.51.100.1', 'x-forwarded-for': '10.0.0.1' }))).toBe('198.51.100.1');
  });
  it('falls back to the first X-Forwarded-For entry and drops ports', () => {
    expect(clientIp(headers({ 'x-forwarded-for': '198.51.100.2:5123, 10.0.0.1' }))).toBe('198.51.100.2');
    expect(clientIp(headers({ 'x-forwarded-for': '[2001:db8::1]:443' }))).toBe('2001:db8::1');
    expect(clientIp(headers({ 'x-forwarded-for': '2001:db8::2' }))).toBe('2001:db8::2');
    expect(clientIp(headers({}))).toBe('');
  });
});

describe('POST /v1/notes/:noteId/comments', () => {
  it('stores a pending comment, an Inbox row, pings ntfy and answers 202', async () => {
    const res = await handlePostComment(request(valid), deps);
    expect(res).toMatchObject({ status: 202, jsonBody: { status: 'received' } });

    const [comment] = stored();
    expect(comment).toMatchObject({
      partitionKey: 'my-note',
      status: 'pending',
      name: 'Matti',
      email: 'matti@example.fi',
      body: valid.body,
      parentId: '',
      isOwner: false,
      noteTitle: 'My note',
      notePath: '/2026/12/my-note',
      createdAt: NOW.toISOString(),
      moderatedAt: '',
      spamScore: 0,
      spamReasons: '[]',
      ipHash: hashIp(KEY, IP),
      userAgent: 'Vitest',
      bodyHash: bodyHash(valid.body),
    });
    expect(comment?.rowKey).toMatch(COMMENT_ID_RE);
    expect(JSON.stringify(comment)).not.toContain(IP);

    expect([...store.inbox.values()]).toEqual([
      {
        partitionKey: 'pending',
        rowKey: comment?.rowKey,
        noteId: 'my-note',
        noteTitle: 'My note',
        name: 'Matti',
        excerpt: valid.body,
        createdAt: NOW.toISOString(),
        spamScore: 0,
      },
    ]);
    expect(turnstile).toHaveBeenCalledWith('tok', IP, 'my-note');
    expect(notify).toHaveBeenCalledWith('Matti', 'My note');
    expect(log.info.mock.calls.flat().join(' ')).not.toContain(IP);
  });

  it('rejects a bad note id with 400', async () => {
    expect((await handlePostComment(request(valid, { noteId: '../x' }), deps)).status).toBe(400);
  });

  it('answers 413 for a body over 16 KB, by header or by length', async () => {
    const byHeader = await handlePostComment(request(valid, { headers: { 'content-length': String(MAX_BODY_BYTES + 1) } }), deps);
    expect(byHeader).toMatchObject({ status: 413 });
    const big = JSON.stringify({ ...valid, body: 'ä'.repeat(9000) });
    expect(await handlePostComment(request(big), deps)).toMatchObject({ status: 413 });
    expect(stored()).toHaveLength(0);
  });

  it('answers 400 for broken JSON or a non-object', async () => {
    expect(await handlePostComment(request('{nope'), deps)).toMatchObject({ status: 400, jsonBody: { error: 'invalid', fields: {} } });
    expect(await handlePostComment(request('[1]'), deps)).toMatchObject({ status: 400 });
  });

  it('drops a honeypot submission silently, before validation or Turnstile', async () => {
    const res = await handlePostComment(request({ website: 'https://spam.example.com' }), deps);
    expect(res).toMatchObject({ status: 202, jsonBody: { status: 'received' } });
    expect(turnstile).not.toHaveBeenCalled();
    expect(stored()).toHaveLength(0);
  });

  it('returns per-field messages', async () => {
    const res = await handlePostComment(request({ ...valid, name: '', email: 'x' }), deps);
    expect(res).toMatchObject({ status: 400, jsonBody: { error: 'invalid', fields: { name: expect.any(String), email: expect.any(String) } } });
    expect(turnstile).not.toHaveBeenCalled();
  });

  it('refuses notes not listed in /comments.json with 403 closed', async () => {
    expect(await handlePostComment(request(valid, { noteId: 'other-note' }), deps)).toMatchObject({ status: 403, jsonBody: { error: 'closed' } });
    expect(turnstile).not.toHaveBeenCalled();
  });

  it('takes comments on old notes: COMMENTS_OPEN_DAYS is 0, no time limit', async () => {
    notes.set('old', { ...NOTE, id: 'old', date: '2009-03-01' });
    expect(await handlePostComment(request(valid, { noteId: 'old' }), deps)).toMatchObject({ status: 202 });
  });

  it('answers 503 when the note list is unavailable', async () => {
    deps.notes = { get: async () => { throw new NotesUnavailableError(); } };
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 503, jsonBody: { error: 'unavailable' } });
  });

  it('answers 403 challenge when Turnstile fails, and 503 when it is unreachable', async () => {
    turnstile.mockResolvedValueOnce({ ok: false, reason: 'cdata' });
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 403, jsonBody: { error: 'challenge' } });
    turnstile.mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 503 });
    expect(stored()).toHaveLength(0);
  });

  it('drops comments from a blocked sender or email with 202', async () => {
    store.setGuard({ partitionKey: 'block', rowKey: blockKey('ip', hashIp(KEY, IP)), kind: 'ip' });
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 202 });
    store.guards.clear();
    store.setGuard({ partitionKey: 'block', rowKey: blockKey('email', 'MATTI@example.fi'), kind: 'email' });
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 202 });
    expect(stored()).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it('sends comments with a blocked word to spam without a push', async () => {
    store.setGuard({ partitionKey: 'block', rowKey: blockKey('word', 'casino'), kind: 'word', value: 'casino' });
    await handlePostComment(request({ ...valid, body: 'Best casino offers here' }), deps);
    expect(stored()[0]).toMatchObject({ status: 'spam', spamReasons: '["blocked-word"]' });
    expect([...store.inbox.values()][0]?.partitionKey).toBe('spam');
    expect(notify).not.toHaveBeenCalled();
  });

  it('limits a sender to three per ten minutes with 429', async () => {
    for (let i = 0; i < RATE_LIMITS.perIpPer10Min; i++) {
      expect((await handlePostComment(request({ ...valid, body: `Comment number ${i}` }), deps)).status).toBe(202);
    }
    const res = await handlePostComment(request({ ...valid, body: 'One more' }), deps);
    expect(res).toMatchObject({ status: 429, jsonBody: { error: 'rate-limited' } });
    expect(stored()).toHaveLength(RATE_LIMITS.perIpPer10Min);
    // The limited attempt did not count against the site.
    expect(store.getGuard(SITE_RATE_PARTITION, rateWindows(NOW).day)?.count).toBe(RATE_LIMITS.perIpPer10Min);
  });

  it('limits a sender per day', async () => {
    store.setGuard({ partitionKey: ratePartition(hashIp(KEY, IP)), rowKey: rateWindows(NOW).day, count: RATE_LIMITS.perIpPerDay });
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 429 });
  });

  it('applies the site-wide daily cap', async () => {
    store.setGuard({ partitionKey: SITE_RATE_PARTITION, rowKey: rateWindows(NOW).day, count: RATE_LIMITS.sitePerDay });
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 429 });
    expect(stored()).toHaveLength(0);
  });

  it('drops a duplicate body on the same note within 24 hours', async () => {
    await handlePostComment(request(valid), deps);
    const again = await handlePostComment(
      request({ ...valid, name: 'Someone else', body: `  ${valid.body.toUpperCase()}  ` }, { headers: { 'cf-connecting-ip': '198.51.100.9' } }),
      deps,
    );
    expect(again).toMatchObject({ status: 202 });
    expect(stored()).toHaveLength(1);
  });

  it('accepts the same body again after 24 hours', async () => {
    store.addComment({ ...(await seed()), bodyHash: bodyHash(valid.body), createdAt: '2026-12-12T12:00:00.000Z' });
    await handlePostComment(request(valid), deps);
    expect(stored()).toHaveLength(2);
  });

  it('sends a high-scoring comment to spam', async () => {
    const body = '<a href="https://a.example.com">x</a> <a href="https://b.example.com">y</a>';
    await handlePostComment(request({ ...valid, body }), deps);
    expect(stored()[0]).toMatchObject({ status: 'spam' });
    expect(JSON.parse(stored()[0]?.spamReasons ?? '[]')).toContain('html');
    expect(notify).not.toHaveBeenCalled();
  });

  it('pushes at most once per cooldown', async () => {
    await handlePostComment(request(valid), deps);
    await handlePostComment(request({ ...valid, body: 'Second comment here' }, { headers: { 'cf-connecting-ip': '198.51.100.3' } }), deps);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('never fails the request when ntfy fails', async () => {
    notify.mockRejectedValueOnce(new Error('ntfy responded 500'));
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 202 });
    expect(log.warn).toHaveBeenCalled();
  });

  it('works without ntfy configured', async () => {
    deps.notify = undefined;
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 202 });
  });

  it('draws a new id when the first one is taken', async () => {
    const zero = () => 0;
    deps.random = zero;
    store.addComment({ ...(await seed()), rowKey: newCommentId(NOW, zero) });
    let calls = 0;
    deps.random = () => (calls++ < 6 ? 0 : 0.5);
    expect(await handlePostComment(request(valid), deps)).toMatchObject({ status: 202 });
    expect(stored()).toHaveLength(2);
  });

  it('keeps a 200-character excerpt in the Inbox', async () => {
    const body = 'x'.repeat(500);
    await handlePostComment(request({ ...valid, body }), deps);
    expect([...store.inbox.values()][0]?.excerpt).toHaveLength(200);
  });
});

async function seed(over: Partial<CommentEntity> = {}): Promise<CommentEntity> {
  return {
    partitionKey: NOTE.id,
    rowKey: 'mjabcdefg-000001',
    status: 'approved',
    name: 'A',
    email: 'a@example.com',
    body: 'First',
    parentId: '',
    isOwner: false,
    noteTitle: NOTE.title,
    notePath: NOTE.path,
    createdAt: '2026-12-10T10:00:00.000Z',
    moderatedAt: '2026-12-10T11:00:00.000Z',
    spamScore: 0,
    spamReasons: '[]',
    ipHash: 'h',
    userAgent: 'ua',
    ...over,
  };
}

describe('GET /v1/notes/:noteId/comments', () => {
  it('returns approved comments oldest first with replies after their parent', async () => {
    store.addComment(await seed({ rowKey: 'c1', createdAt: '2026-12-10T10:00:00.000Z' }));
    store.addComment(await seed({ rowKey: 'c2', name: 'B', createdAt: '2026-12-11T10:00:00.000Z' }));
    store.addComment(await seed({ rowKey: 'r1', name: 'Jussi', isOwner: true, parentId: 'c1', createdAt: '2026-12-12T10:00:00.000Z', ipHash: '' }));
    store.addComment(await seed({ rowKey: 'p1', status: 'pending', createdAt: '2026-12-09T10:00:00.000Z' }));
    store.addComment(await seed({ rowKey: 'x1', status: 'pending' }));
    store.addComment(await seed({ rowKey: 'r2', isOwner: true, parentId: 'x1' }));
    store.addComment(await seed({ partitionKey: 'other', rowKey: 'o1' }));

    const res = await handleGetComments(request(undefined), deps);
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ 'Cache-Control': 'public, max-age=60, s-maxage=60' });
    expect(res.jsonBody).toEqual({
      noteId: 'my-note',
      comments: [
        { id: 'c1', parentId: '', name: 'A', isOwner: false, createdAt: '2026-12-10T10:00:00.000Z', body: 'First' },
        { id: 'r1', parentId: 'c1', name: 'Jussi', isOwner: true, createdAt: '2026-12-12T10:00:00.000Z', body: 'First' },
        { id: 'c2', parentId: '', name: 'B', isOwner: false, createdAt: '2026-12-11T10:00:00.000Z', body: 'First' },
      ],
    });
    // Never leaks private fields.
    expect(JSON.stringify(res.jsonBody)).not.toMatch(/email|ipHash|userAgent/);
  });

  it('returns an empty list for an unknown note and 400 for a bad id', async () => {
    expect((await handleGetComments(request(undefined, { noteId: 'nothing-here' }), deps)).jsonBody).toEqual({ noteId: 'nothing-here', comments: [] });
    expect((await handleGetComments(request(undefined, { noteId: 'Bad_Id' }), deps)).status).toBe(400);
  });
});

describe('GET /v1/health', () => {
  it('reports the commit, and 503 without detail when config is invalid', () => {
    expect(handleHealth('abc123', true)).toMatchObject({ status: 200, jsonBody: { ok: true, commit: 'abc123' } });
    expect(handleHealth('abc123', false)).toMatchObject({ status: 503, jsonBody: { ok: false, commit: 'abc123', error: 'config' } });
  });
});
