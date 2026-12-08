import type { ContainerClient } from '@azure/storage-blob';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE } from '@shared/api';
import type { Draft, DraftSummary, PublishResult } from '@shared/types';
import { createApp } from './app';
import { loadConfig } from './config';
import { BlobDraftStore, draftRoutes, isDraftId, MemoryDraftStore } from './drafts';
import type { GitHubProvider } from './github';
import { MemoryImageStore } from './images';

const SHA = 'a'.repeat(40);
const json = (body: unknown) => ({
  method: 'PUT',
  headers: { 'Content-Type': 'application/json', [CSRF_HEADER]: CSRF_VALUE },
  body: JSON.stringify(body),
});

function routes(store = new MemoryDraftStore()) {
  let t = Date.parse('2026-12-08T10:00:00Z');
  const app = new Hono().route('/api/drafts', draftRoutes(store, () => new Date((t += 1000))));
  return { app, store };
}

describe('draft ids', () => {
  it('accepts note ids and new-note ids', () => {
    expect(isDraftId('a-look-at-windows-365-the-cloud-pc-service')).toBe(true);
    expect(isDraftId('new-k3j2h4g5')).toBe(true);
  });
  it('rejects anything unsafe in a blob or branch name', () => {
    for (const id of ['', '../x', 'a/b', 'A-B', 'a.b', '-a', 'a b', 'x'.repeat(161)]) expect(isDraftId(id)).toBe(false);
  });
});

describe('draft routes (memory store)', () => {
  it('saves, reads, lists newest first and deletes', async () => {
    const { app } = routes();
    const a = await app.request('/api/drafts/new-abc123', json({ path: 'src/content/blog/x.md', baseSha: null, text: '---\ntitle: X\n---\n', title: 'X' }));
    expect(a.status).toBe(200);
    const { updatedAt } = (await a.json()) as { updatedAt: string };
    expect(updatedAt).toBe('2026-12-08T10:00:01.000Z');
    await app.request('/api/drafts/old-note', json({ path: 'src/content/blog/old-note.md', baseSha: SHA, text: 'y', title: 'Old' }));

    const got = (await (await app.request('/api/drafts/new-abc123')).json()) as Draft;
    expect(got).toEqual({ id: 'new-abc123', path: 'src/content/blog/x.md', baseSha: null, text: '---\ntitle: X\n---\n', title: 'X', updatedAt });

    const list = (await (await app.request('/api/drafts')).json()) as DraftSummary[];
    expect(list.map((d) => [d.id, d.isNew])).toEqual([
      ['old-note', false],
      ['new-abc123', true],
    ]);

    const del = await app.request('/api/drafts/new-abc123', { method: 'DELETE', headers: { [CSRF_HEADER]: CSRF_VALUE } });
    expect(del.status).toBe(204);
    const gone = await app.request('/api/drafts/new-abc123');
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: 'not-found' });
  });

  it('keeps lastPublish across saves and ignores client-sent updatedAt/lastPublish', async () => {
    const { app, store } = routes();
    const lastPublish: PublishResult = {
      target: 'site', branch: 'master', commitSha: SHA, blobSha: SHA, path: 'src/content/blog/n.md', at: '2026-12-01T00:00:00Z', liveUrl: 'https://x/2026/12/n',
    };
    await store.put({ id: 'n', path: 'src/content/blog/n.md', baseSha: SHA, text: 'a', title: 'N', updatedAt: '2026-01-01T00:00:00Z', lastPublish });
    await app.request('/api/drafts/n', json({ path: 'src/content/blog/n.md', baseSha: SHA, text: 'b', title: 'N', updatedAt: '1999', lastPublish: null }));
    const d = await store.get('n');
    expect(d?.text).toBe('b');
    expect(d?.lastPublish).toEqual(lastPublish);
    expect(d?.updatedAt).toBe('2026-12-08T10:00:01.000Z');
  });

  it('rejects bad ids and bodies', async () => {
    const { app } = routes();
    expect((await app.request('/api/drafts/Bad.Id')).status).toBe(400);
    expect((await app.request('/api/drafts/a', json({ path: 'p', baseSha: 'nope', text: '', title: '' }))).status).toBe(400);
    expect((await app.request('/api/drafts/a', json({ path: 'p', text: '' }))).status).toBe(400);
  });
});

describe('drafts through createApp', () => {
  const cfg = loadConfig({ DEV_USER_OID: 'me', GITHUB_BRANCH: 'refresh/notes' });
  const app = createApp({
    cfg,
    secrets: { get: async () => undefined, set: async () => {} },
    github: {} as GitHubProvider,
    drafts: new MemoryDraftStore(),
    images: new MemoryImageStore(),
    version: 'test',
  });

  it('requires the CSRF header on PUT', async () => {
    const res = await app.request('/api/drafts/x', { method: 'PUT', body: '{}', headers: { 'Content-Type': 'application/json' } });
    expect(res.status).toBe(403);
  });
  it('serves the routes', async () => {
    const res = await app.request('/api/drafts/x', json({ path: '', baseSha: null, text: '', title: '' }));
    expect(res.status).toBe(200);
    expect(((await (await app.request('/api/drafts')).json()) as DraftSummary[]).length).toBe(1);
  });
  it('reports siteBranchIsProd in /api/config', async () => {
    expect(await (await app.request('/api/config')).json()).toMatchObject({ branch: 'refresh/notes', siteBranchIsProd: false });
  });
});

/** Just enough of ContainerClient for BlobDraftStore. */
function fakeContainer() {
  const blobs = new Map<string, { data: Buffer; metadata: Record<string, string>; contentType?: string }>();
  const container = {
    getBlockBlobClient: (name: string) => ({
      uploadData: async (data: Buffer, o: { metadata: Record<string, string>; blobHTTPHeaders: { blobContentType: string } }) => {
        blobs.set(name, { data, metadata: o.metadata, contentType: o.blobHTTPHeaders.blobContentType });
      },
      downloadToBuffer: async () => {
        const b = blobs.get(name);
        if (!b) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
        return b.data;
      },
      deleteIfExists: async () => ({ succeeded: blobs.delete(name) }),
    }),
    listBlobsFlat: async function* ({ prefix }: { prefix: string }) {
      for (const [name, b] of blobs) if (name.startsWith(prefix)) yield { name, metadata: b.metadata };
    },
  };
  return { blobs, container: container as unknown as ContainerClient };
}

describe('BlobDraftStore', () => {
  it('stores drafts/<id>.json with list metadata, and lists from it', async () => {
    const { blobs, container } = fakeContainer();
    const store = new BlobDraftStore(container);
    const draft: Draft = { id: 'new-x1', path: 'src/content/blog/å.md', baseSha: null, text: 't', title: 'Hyvää päivää', updatedAt: '2026-12-08T10:00:00.000Z' };
    await store.put(draft);
    await store.put({ ...draft, id: 'b', baseSha: SHA, updatedAt: '2026-12-08T11:00:00.000Z' });
    const blob = blobs.get('drafts/new-x1.json')!;
    expect(blob.contentType).toBe('application/json');
    expect(Object.values(blob.metadata).every((v) => /^[\x20-\x7e]*$/.test(v))).toBe(true);
    expect(await store.get('new-x1')).toEqual(draft);
    expect(await store.list()).toEqual([
      { id: 'b', path: draft.path, title: draft.title, updatedAt: '2026-12-08T11:00:00.000Z', baseSha: SHA, isNew: false },
      { id: 'new-x1', path: draft.path, title: draft.title, updatedAt: draft.updatedAt, baseSha: null, isNew: true },
    ]);
    expect(await store.get('missing')).toBeUndefined();
    expect(await store.delete('b')).toBe(true);
    await expect(store.get('../etc')).rejects.toThrow(/Invalid draft id/);
  });
});
