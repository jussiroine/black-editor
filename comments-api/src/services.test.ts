// notes.ts, turnstile.ts, ntfy.ts, purge.ts and the rate window keys, with fake fetch and store.
import { describe, expect, it, vi } from 'vitest';
import { PURGE_AFTER_DAYS, TURNSTILE_ACTION, type CommentEntity } from '../../shared/comments';
import { isOpen, NOTES_PARTIAL_TTL_MS, NOTES_TTL_MS, NotesSource, NotesUnavailableError, type FetchLike } from './notes';
import { createNtfyNotifier, NTFY_CLICK, NTFY_TITLE } from './ntfy';
import { purge } from './purge';
import { rateWindows } from './store';
import { MemoryStore } from './testing/memory-store';
import { createTurnstileVerifier, SITEVERIFY_URL } from './turnstile';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('rateWindows', () => {
  it('names the 10-minute and day windows in UTC', () => {
    expect(rateWindows(new Date('2026-03-04T05:47:00Z'))).toEqual({ tenMinutes: 'm:20260304054', day: 'd:20260304' });
    expect(rateWindows(new Date('2026-12-31T23:09:59Z'))).toEqual({ tenMinutes: 'm:20261231230', day: 'd:20261231' });
  });
});

describe('isOpen', () => {
  const now = new Date('2026-12-13T00:00:00Z');
  it('is open for 90 days after the note date', () => {
    expect(isOpen({ date: '2026-12-13' }, now, 90)).toBe(true);
    expect(isOpen({ date: '2026-09-14' }, now, 90)).toBe(true); // exactly 90 days
    expect(isOpen({ date: '2026-09-13' }, now, 90)).toBe(false);
    expect(isOpen({ date: 'not a date' }, now, 90)).toBe(false);
    // 0, the current setting: no limit.
    expect(isOpen({ date: '2009-01-01' }, now, 0)).toBe(true);
    expect(isOpen({ date: '2009-01-01' }, now)).toBe(true);
    expect(isOpen({ date: 'not a date' }, now, 0)).toBe(false);
  });
});

describe('NotesSource', () => {
  const prod = { generatedAt: '', openDays: 90, notes: [{ id: 'a', title: 'A prod', path: '/2026/12/a', date: '2026-12-01' }] };
  const dev = {
    generatedAt: '',
    openDays: 90,
    notes: [
      { id: 'a', title: 'A dev', path: '/2026/12/a', date: '2026-12-01' },
      { id: 'b', title: 'B', path: '/2026/12/b', date: '2026-12-02' },
      { id: 'BAD ID', title: 'x', path: '/x', date: '2026-12-02' },
    ],
  };

  function source(fetchImpl: FetchLike, clock = () => 0) {
    return new NotesSource(['https://prod.example', 'https://dev.example'], fetchImpl, clock);
  }

  it('unions both origins by id, prod first, and skips bad entries', async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url) => json(url.startsWith('https://prod') ? prod : dev));
    const notes = await source(fetchImpl).all();
    expect([...notes.keys()]).toEqual(['a', 'b']);
    expect(notes.get('a')?.title).toBe('A prod');
    expect(fetchImpl).toHaveBeenCalledWith('https://prod.example/comments.json', expect.anything());
  });

  it('caches for ten minutes', async () => {
    let t = 0;
    const fetchImpl = vi.fn<FetchLike>(async (url) => json(url.startsWith('https://prod') ? prod : dev));
    const s = source(fetchImpl, () => t);
    await s.get('a');
    t = NOTES_TTL_MS - 1;
    await s.get('a');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    t = NOTES_TTL_MS + 1;
    await s.get('a');
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('tolerates one origin failing, caching that result briefly', async () => {
    let t = 0;
    const fetchImpl = vi.fn<FetchLike>(async (url) => (url.startsWith('https://prod') ? json({}, 500) : json(dev)));
    const s = source(fetchImpl, () => t);
    expect((await s.get('b'))?.title).toBe('B');
    t = NOTES_PARTIAL_TTL_MS + 1;
    await s.all();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('reloads on a miss when the list is over a minute old', async () => {
    let t = 0;
    let withC = false;
    const fetchImpl = vi.fn<FetchLike>(async () =>
      json({ ...prod, notes: [...prod.notes, ...(withC ? [{ id: 'c', title: 'C', path: '/c', date: '2026-12-12' }] : [])] }),
    );
    const s = source(fetchImpl, () => t);
    expect(await s.get('c')).toBeUndefined();
    withC = true;
    t = 30_000;
    expect(await s.get('c')).toBeUndefined(); // too soon to reload
    t = NOTES_PARTIAL_TTL_MS + 1;
    expect((await s.get('c'))?.title).toBe('C');
  });

  it('falls back to the last good list, and throws when there never was one', async () => {
    let fail = false;
    let t = 0;
    const fetchImpl = vi.fn<FetchLike>(async () => {
      if (fail) throw new Error('down');
      return json(prod);
    });
    const s = source(fetchImpl, () => t);
    await s.all();
    fail = true;
    t = NOTES_TTL_MS + 1;
    expect((await s.get('a'))?.title).toBe('A prod');

    const empty = source(async () => {
      throw new Error('down');
    });
    await expect(empty.get('a')).rejects.toBeInstanceOf(NotesUnavailableError);
  });
});

describe('Turnstile verifier', () => {
  const good = { success: true, action: TURNSTILE_ACTION, hostname: 'jussiroine.com', cdata: 'my-note' };
  const verifier = (fetchImpl: FetchLike) =>
    createTurnstileVerifier({ secret: 's3cret', allowedHostnames: ['jussiroine.com', 'blackhole-dev.azurewebsites.net'], fetchImpl });

  it('posts secret, response, remoteip and an idempotency key', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json(good));
    expect(await verifier(fetchImpl)('tok', '203.0.113.7', 'my-note')).toEqual({ ok: true });
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(SITEVERIFY_URL);
    const sent = JSON.parse(String(init?.body));
    expect(sent).toMatchObject({ secret: 's3cret', response: 'tok', remoteip: '203.0.113.7' });
    expect(sent.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('refuses a missing token without calling siteverify', async () => {
    const fetchImpl = vi.fn<FetchLike>();
    expect(await verifier(fetchImpl)('', '1.2.3.4', 'my-note')).toEqual({ ok: false, reason: 'missing' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...good, success: false }, 'failed'],
    [{ ...good, action: 'login' }, 'action'],
    [{ ...good, hostname: 'evil.example' }, 'hostname'],
    [{ ...good, cdata: 'another-note' }, 'cdata'],
  ])('checks %o', async (response, reason) => {
    expect(await verifier(async () => json(response))('tok', '', 'my-note')).toEqual({ ok: false, reason });
  });

  it('retries once with the same key, then reports unavailable', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => json({}, 502));
    expect(await verifier(fetchImpl)('tok', '', 'my-note')).toEqual({ ok: false, reason: 'unavailable' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const keys = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).idempotency_key);
    expect(keys[0]).toBe(keys[1]);

    const flaky = vi.fn<FetchLike>().mockRejectedValueOnce(new Error('reset')).mockResolvedValueOnce(json(good));
    expect(await verifier(flaky)('tok', '', 'my-note')).toEqual({ ok: true });
  });
});

describe('ntfy notifier', () => {
  it('sends title, click, tags and only the name and note title', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('{}'));
    await createNtfyNotifier({ topicUrl: 'https://ntfy.sh/abc', token: 'tk_x', fetchImpl })('Matti', 'My note');
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('https://ntfy.sh/abc');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ Title: NTFY_TITLE, Click: NTFY_CLICK, Tags: 'speech_balloon', Authorization: 'Bearer tk_x' });
    expect(init?.body).toBe('Matti on “My note”');
  });

  it('omits Authorization without a token and throws on an error status', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('', { status: 429 }));
    await expect(createNtfyNotifier({ topicUrl: 'https://ntfy.sh/abc', fetchImpl })('A', 'B')).rejects.toThrow('429');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).not.toHaveProperty('Authorization');
  });
});

describe('purge', () => {
  const now = new Date('2026-12-13T03:00:00Z');
  const day = 86_400_000;
  const ago = (days: number) => new Date(now.getTime() - days * day).toISOString();
  const comment = (over: Partial<CommentEntity>): CommentEntity => ({
    partitionKey: 'n',
    rowKey: 'x',
    status: 'spam',
    name: 'a',
    email: '',
    body: 'b',
    parentId: '',
    isOwner: false,
    noteTitle: 't',
    notePath: '/p',
    createdAt: ago(40),
    moderatedAt: '',
    spamScore: 0,
    spamReasons: '[]',
    ipHash: '',
    userAgent: '',
    ...over,
  });

  it('purges old spam and rejected comments with their Inbox rows and replies, and old rate rows', async () => {
    const store = new MemoryStore();
    store.addComment(comment({ rowKey: 'old-spam' }));
    store.addComment(comment({ rowKey: 'new-spam', createdAt: ago(PURGE_AFTER_DAYS - 1) }));
    store.addComment(comment({ rowKey: 'old-rejected', status: 'rejected', moderatedAt: ago(PURGE_AFTER_DAYS + 1) }));
    store.addComment(comment({ rowKey: 'recently-rejected', status: 'rejected', moderatedAt: ago(2) }));
    store.addComment(comment({ rowKey: 'reply', status: 'approved', isOwner: true, parentId: 'old-rejected' }));
    store.addComment(comment({ rowKey: 'old-approved', status: 'approved' }));
    store.addComment(comment({ rowKey: 'old-pending', status: 'pending' }));
    await store.createInbox({ partitionKey: 'spam', rowKey: 'old-spam', noteId: 'n', noteTitle: 't', name: 'a', excerpt: 'b', createdAt: ago(40), spamScore: 9 });
    store.setGuard({ partitionKey: 'rate:abc', rowKey: 'd:20261210', count: 3, timestamp: new Date(ago(3)) });
    store.setGuard({ partitionKey: 'rate:site', rowKey: 'd:20261212', count: 3, timestamp: new Date(ago(1)) });
    store.setGuard({ partitionKey: 'block', rowKey: 'word:x', timestamp: new Date(ago(300)) });

    const result = await purge(store, now);
    expect(result).toEqual({ comments: 2, replies: 1, rateRows: 1 });
    expect([...store.comments.values()].map((c) => c.rowKey).sort()).toEqual([
      'new-spam',
      'old-approved',
      'old-pending',
      'recently-rejected',
    ]);
    expect(store.inbox.size).toBe(0);
    expect([...store.guards.values()].map((g) => g.partitionKey).sort()).toEqual(['block', 'rate:site']);
  });
});
