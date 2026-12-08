import type { ContainerClient } from '@azure/storage-blob';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Draft, DraftSaveResponse, DraftSummary } from '@shared/types';
import type { AppEnv } from './auth';

/**
 * Draft ids: a note id (every id on the site is lowercase kebab-case, up to ~130
 * characters) or 'new-' + a random id. Kept to [a-z0-9_-] so an id is always safe
 * in a blob name and in the branch name editor/<id>.
 */
export const DRAFT_ID = /^[a-z0-9][a-z0-9_-]{0,159}$/;
export const isDraftId = (id: string) => DRAFT_ID.test(id);

/** Upper bound of a note's text (a long note is ~50 KB). */
export const MAX_NOTE_BYTES = 2 * 1024 * 1024;

export const GIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface DraftStore {
  /** Newest first. */
  list(): Promise<DraftSummary[]>;
  get(id: string): Promise<Draft | undefined>;
  put(draft: Draft): Promise<void>;
  /** True if a draft was deleted. */
  delete(id: string): Promise<boolean>;
}

function summary(d: Pick<Draft, 'id' | 'path' | 'title' | 'updatedAt' | 'baseSha'>): DraftSummary {
  return { id: d.id, path: d.path, title: d.title, updatedAt: d.updatedAt, baseSha: d.baseSha, isNew: d.baseSha === null };
}

const newestFirst = (a: DraftSummary, b: DraftSummary) => b.updatedAt.localeCompare(a.updatedAt);

function assertId(id: string): void {
  if (!isDraftId(id)) throw new Error('Invalid draft id');
}

/** Drafts in process memory (dev, tests). */
export class MemoryDraftStore implements DraftStore {
  private drafts = new Map<string, Draft>();

  async list(): Promise<DraftSummary[]> {
    return [...this.drafts.values()].map(summary).sort(newestFirst);
  }

  async get(id: string): Promise<Draft | undefined> {
    const d = this.drafts.get(id);
    return d && structuredClone(d);
  }

  async put(draft: Draft): Promise<void> {
    assertId(draft.id);
    this.drafts.set(draft.id, structuredClone(draft));
  }

  async delete(id: string): Promise<boolean> {
    return this.drafts.delete(id);
  }
}

/** Blob metadata values must be ASCII: encode, and cap so the 8 KB metadata limit is never near. */
const meta = (s: string) => encodeURIComponent(s.slice(0, 300));
const unmeta = (s: string | undefined) => {
  try {
    return s === undefined ? undefined : decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

/**
 * Drafts as JSON blobs drafts/<id>.json in the private drafts container. The list
 * fields are mirrored in blob metadata, so listing needs no downloads.
 */
export class BlobDraftStore implements DraftStore {
  constructor(private container: ContainerClient) {}

  private blob(id: string) {
    assertId(id);
    return this.container.getBlockBlobClient(`drafts/${id}.json`);
  }

  async list(): Promise<DraftSummary[]> {
    const out: DraftSummary[] = [];
    for await (const b of this.container.listBlobsFlat({ prefix: 'drafts/', includeMetadata: true })) {
      const id = /^drafts\/(.+)\.json$/.exec(b.name)?.[1];
      if (!id || !isDraftId(id)) continue;
      const m = b.metadata ?? {};
      const path = unmeta(m.path);
      const title = unmeta(m.title);
      const updatedAt = unmeta(m.updatedat);
      if (path !== undefined && title !== undefined && updatedAt && m.basesha) {
        out.push(summary({ id, path, title, updatedAt, baseSha: m.basesha === 'none' ? null : m.basesha }));
      } else {
        // Written without metadata (by hand, say): read the draft itself.
        const d = await this.get(id);
        if (d) out.push(summary(d));
      }
    }
    return out.sort(newestFirst);
  }

  async get(id: string): Promise<Draft | undefined> {
    try {
      const buf = await this.blob(id).downloadToBuffer();
      return JSON.parse(buf.toString('utf8')) as Draft;
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) return undefined;
      throw err;
    }
  }

  async put(draft: Draft): Promise<void> {
    const body = Buffer.from(JSON.stringify(draft), 'utf8');
    await this.blob(draft.id).uploadData(body, {
      blobHTTPHeaders: { blobContentType: 'application/json', blobCacheControl: 'no-store' },
      metadata: {
        path: meta(draft.path),
        title: meta(draft.title),
        updatedat: meta(draft.updatedAt),
        basesha: draft.baseSha ?? 'none',
      },
    });
  }

  async delete(id: string): Promise<boolean> {
    return (await this.blob(id).deleteIfExists({ deleteSnapshots: 'include' })).succeeded;
  }
}

const saveSchema = z.object({
  path: z.string().max(300),
  baseSha: z.string().regex(GIT_SHA, 'expected a git SHA').nullable(),
  text: z.string().refine((t) => Buffer.byteLength(t, 'utf8') <= MAX_NOTE_BYTES, 'text is too large'),
  title: z.string().max(1000),
});

export const describeIssues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');

const notFound = { error: 'not-found' } as const;
const badId = { error: 'invalid', message: 'Invalid draft id' } as const;

/** /api/drafts routes. */
export function draftRoutes(store: DraftStore, now: () => Date = () => new Date()) {
  const r = new Hono<AppEnv>();

  r.get('/', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json<DraftSummary[]>(await store.list());
  });

  r.get('/:id', async (c) => {
    const id = c.req.param('id');
    if (!isDraftId(id)) return c.json(badId, 400);
    const d = await store.get(id);
    if (!d) return c.json(notFound, 404);
    c.header('Cache-Control', 'no-store');
    return c.json<Draft>(d);
  });

  r.put(
    '/:id',
    bodyLimit({ maxSize: MAX_NOTE_BYTES + 64 * 1024, onError: (c) => c.json({ error: 'too-large' }, 413) }),
    async (c) => {
      const id = c.req.param('id');
      if (!isDraftId(id)) return c.json(badId, 400);
      const parsed = saveSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: 'invalid', message: describeIssues(parsed.error) }, 400);
      const previous = await store.get(id);
      const updatedAt = now().toISOString();
      const draft: Draft = { id, ...parsed.data, updatedAt };
      if (previous?.lastPublish) draft.lastPublish = previous.lastPublish;
      await store.put(draft);
      return c.json<DraftSaveResponse>({ updatedAt });
    },
  );

  r.delete('/:id', async (c) => {
    const id = c.req.param('id');
    if (!isDraftId(id)) return c.json(badId, 400);
    await store.delete(id);
    return c.body(null, 204);
  });

  return r;
}
