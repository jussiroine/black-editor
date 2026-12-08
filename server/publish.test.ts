import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { DeployStatus, PublishConflict, PublishResult } from '@shared/types';
import { loadConfig } from './config';
import { MemoryDraftStore } from './drafts';
import type { GitHubClient } from './github';
import type { NoteFile } from './notes-index';
import { deployRoutes, publishRoutes, validateNote, type IndexSource } from './publish';

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const sha = () => randomBytes(20).toString('hex');
const blobSha = (text: string) => createHash('sha1').update(text).digest('hex');

/**
 * A tiny in-memory GitHub: commits are path→file snapshots, refs point at commits.
 * Implements the octokit calls publishing uses, with GitHub's sha checks.
 */
function fakeGitHub(branch: string, files: Record<string, string>) {
  const commits = new Map<string, Map<string, { sha: string; text: string }>>();
  const refs = new Map<string, string>();
  const root = sha();
  commits.set(root, new Map(Object.entries(files).map(([p, t]) => [p, { sha: blobSha(t), text: t }])));
  refs.set(branch, root);
  const writes: Record<string, unknown>[] = [];
  const dispatches: Record<string, unknown>[] = [];
  const tree = (ref: string) => commits.get(refs.get(ref) ?? ref);
  let beforeWrite: (() => void) | undefined;

  const octokit = {
    rest: {
      repos: {
        getContent: vi.fn(async ({ path, ref }: { path: string; ref: string }) => {
          const f = tree(ref)?.get(path);
          if (!f) throw httpError(404);
          return { data: { type: 'file', encoding: 'base64', sha: f.sha, content: Buffer.from(f.text).toString('base64') } };
        }),
        createOrUpdateFileContents: vi.fn(async (p: { path: string; branch: string; sha?: string; content: string } & Record<string, unknown>) => {
          beforeWrite?.();
          const t = tree(p.branch);
          if (!t) throw httpError(404);
          const existing = t.get(p.path);
          if (existing && !p.sha) throw httpError(422);
          if (p.sha && existing?.sha !== p.sha) throw httpError(409);
          writes.push(p);
          const text = Buffer.from(p.content, 'base64').toString('utf8');
          const next = new Map(t).set(p.path, { sha: blobSha(text), text });
          const commit = sha();
          commits.set(commit, next);
          refs.set(p.branch, commit);
          return { data: { content: { sha: blobSha(text) }, commit: { sha: commit } } };
        }),
      },
      git: {
        getRef: vi.fn(async ({ ref }: { ref: string }) => {
          const s = refs.get(ref.replace(/^heads\//, ''));
          if (!s) throw httpError(404);
          return { data: { object: { sha: s } } };
        }),
        updateRef: vi.fn(async ({ ref, sha: s, force }: { ref: string; sha: string; force: boolean }) => {
          const name = ref.replace(/^heads\//, '');
          if (!refs.has(name)) throw httpError(422);
          expect(force).toBe(true);
          refs.set(name, s);
        }),
        createRef: vi.fn(async ({ ref, sha: s }: { ref: string; sha: string }) => {
          refs.set(ref.replace(/^refs\/heads\//, ''), s);
        }),
      },
      actions: {
        createWorkflowDispatch: vi.fn(async (p: Record<string, unknown>) => {
          dispatches.push(p);
        }),
      },
    },
  };
  const gh = { octokit, graphql: vi.fn(), owner: 'o', repo: 'r' } as unknown as GitHubClient;
  return {
    gh,
    octokit,
    refs,
    writes,
    dispatches,
    fileAt: (ref: string, path: string) => tree(ref)?.get(path),
    /** Simulate a commit landing between the conflict check and the write. */
    raceWith: (path: string, text: string) => {
      beforeWrite = () => {
        beforeWrite = undefined;
        const next = new Map(tree(branch)).set(path, { sha: blobSha(text), text });
        const c = sha();
        commits.set(c, next);
        refs.set(branch, c);
      };
    },
  };
}

function fakeIndex(files: Record<string, string>) {
  const texts = new Map<string, NoteFile>();
  for (const [path, text] of Object.entries(files)) {
    const name = path.split('/').pop()!;
    const id = /^slug: (.+)$/m.exec(text)?.[1] ?? name.replace(/\.mdx?$/, '');
    texts.set(id, { path, name, blobSha: blobSha(text), text });
  }
  const index = { get: async () => ({ headSha: 'h', texts }), invalidate: vi.fn(() => {}) };
  return index satisfies IndexSource;
}

const EXISTING = 'src/content/blog/old-note.md';
const OLD_TEXT = '---\ntitle: Old note\ndate: 2025-05-01\ntags: [security]\n---\n\nBody.\n';
const NEW_TEXT = '---\ntitle: "Brand new"\ndate: 2026-12-08\nsummary: Hello.\n---\n\nText.\n';

function setup(branch = 'refresh/notes', env: Record<string, string> = {}) {
  const files = { [EXISTING]: OLD_TEXT, 'src/content/blog/legacy.mdx': '---\ntitle: L\ndate: 2020-01-01\nslug: taken-slug\n---\n' };
  const cfg = loadConfig({ GITHUB_BRANCH: branch, DEPLOY_WORKFLOW: 'deploy-azure-webapp.yml', ...env });
  const fake = fakeGitHub(branch, files);
  const index = fakeIndex(files);
  const drafts = new MemoryDraftStore();
  const app = new Hono().route(
    '/api/publish',
    publishRoutes({
      cfg,
      github: { get: async () => fake.gh },
      index,
      drafts,
      now: () => new Date('2026-12-08T12:00:00Z'),
      correlationId: () => 'be-0123456789ab',
    }),
  );
  const publish = (body: Record<string, unknown>) =>
    app.request('/api/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { cfg, fake, index, drafts, publish };
}

describe('validateNote', () => {
  it('returns id, title and date', () => {
    expect(validateNote('src/content/blog/brand-new.md', NEW_TEXT, true)).toEqual({ id: 'brand-new', title: 'Brand new', date: new Date('2026-12-08') });
  });
  it('lists schema problems', () => {
    expect(() => validateNote('src/content/blog/x.md', '---\ndate: nope\ntags: [cooking]\n---\n', true)).toThrow(/title.*date.*tags|title.*tags/s);
  });
  it('rejects bad paths', () => {
    for (const p of ['src/content/blog/Upper.md', 'src/content/blog/x.txt', 'src/content/blog/../x.md', 'src/content/blog/a/b.md', 'README.md', 'src/content/blog/a_b.md']) {
      expect(() => validateNote(p, NEW_TEXT, true)).toThrow();
    }
    expect(() => validateNote('src/content/blog/../../x.md', NEW_TEXT, false)).toThrow();
  });
  it('rejects broken YAML, missing front matter and unsafe slugs', () => {
    expect(() => validateNote('src/content/blog/x.md', '---\ntitle: [x\n---\n', true)).toThrow(/YAML/);
    expect(() => validateNote('src/content/blog/x.md', 'no front matter', true)).toThrow(/front matter/);
    expect(() => validateNote('src/content/blog/x.md', '---\ntitle: X\ndate: 2026-01-01\nslug: ../../evil\n---\n', true)).toThrow(/slug/);
  });
});

describe('POST /api/publish, target site (branch is not master)', () => {
  it('commits a new note, dispatches a dev deploy of the branch and updates the draft', async () => {
    const { fake, drafts, index, publish } = setup('refresh/notes', { COMMIT_AUTHOR_NAME: 'Jussi Roine', COMMIT_AUTHOR_EMAIL: 'j@users.noreply.github.com' });
    await drafts.put({ id: 'new-abc', path: 'src/content/blog/brand-new.md', baseSha: null, text: NEW_TEXT, title: 'Brand new', updatedAt: '2026-12-08T11:00:00.000Z' });

    const res = await publish({ draftId: 'new-abc', target: 'site', path: 'src/content/blog/brand-new.md', baseSha: null, text: NEW_TEXT });
    expect(res.status).toBe(200);
    const r = (await res.json()) as PublishResult;
    expect(r).toMatchObject({
      target: 'site',
      branch: 'refresh/notes',
      path: 'src/content/blog/brand-new.md',
      blobSha: blobSha(NEW_TEXT),
      at: '2026-12-08T12:00:00.000Z',
      deploy: { environment: 'dev', correlation: 'be-0123456789ab' },
      liveUrl: 'https://blackhole-dev.azurewebsites.net/2026/12/brand-new',
    });
    expect(r.commitSha).toBe(fake.refs.get('refresh/notes'));
    expect(fake.fileAt('refresh/notes', 'src/content/blog/brand-new.md')?.text).toBe(NEW_TEXT);

    expect(fake.writes[0]).toMatchObject({
      message: 'Note: Brand new',
      branch: 'refresh/notes',
      author: { name: 'Jussi Roine', email: 'j@users.noreply.github.com' },
      committer: { name: 'Jussi Roine', email: 'j@users.noreply.github.com' },
    });
    expect(fake.writes[0]).not.toHaveProperty('sha');
    expect(fake.dispatches).toEqual([
      { owner: 'o', repo: 'r', workflow_id: 'deploy-azure-webapp.yml', ref: 'refresh/notes', inputs: { environment: 'dev', correlation: 'be-0123456789ab' } },
    ]);
    expect(index.invalidate).toHaveBeenCalled();

    const d = await drafts.get('new-abc');
    expect(d).toMatchObject({ id: 'new-abc', baseSha: r.blobSha, path: r.path, lastPublish: r, updatedAt: '2026-12-08T11:00:00.000Z' });
  });

  it('edits an existing note with its sha and the Update: message; no author without config', async () => {
    const { fake, publish } = setup();
    const text = OLD_TEXT.replace('Body.', 'New body.');
    const res = await publish({ draftId: 'old-note', target: 'site', path: EXISTING, baseSha: blobSha(OLD_TEXT), text });
    expect(res.status).toBe(200);
    expect(fake.writes[0]).toMatchObject({ message: 'Update: Old note', sha: blobSha(OLD_TEXT) });
    expect(fake.writes[0]).not.toHaveProperty('author');
    expect(((await res.json()) as PublishResult).liveUrl).toBe('https://blackhole-dev.azurewebsites.net/2025/05/old-note');
  });

  it('uses a given commit message', async () => {
    const { fake, publish } = setup();
    await publish({ draftId: 'old-note', target: 'site', path: EXISTING, baseSha: blobSha(OLD_TEXT), text: OLD_TEXT + 'x', message: 'Fix typo' });
    expect(fake.writes[0]).toMatchObject({ message: 'Fix typo' });
  });

  it('409s with the current text when the file changed since baseSha', async () => {
    const { fake, publish } = setup();
    const res = await publish({ draftId: 'old-note', target: 'site', path: EXISTING, baseSha: 'b'.repeat(40), text: OLD_TEXT + 'x' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual<PublishConflict>({
      error: 'conflict',
      message: expect.any(String) as string,
      current: { sha: blobSha(OLD_TEXT), text: OLD_TEXT },
    });
    expect(fake.writes).toHaveLength(0);
    expect(fake.dispatches).toHaveLength(0);
  });

  it('409s when a commit lands between the check and the write', async () => {
    const { fake, publish } = setup();
    fake.raceWith(EXISTING, OLD_TEXT + 'theirs');
    const res = await publish({ draftId: 'old-note', target: 'site', path: EXISTING, baseSha: blobSha(OLD_TEXT), text: OLD_TEXT + 'mine' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as PublishConflict).current?.text).toBe(OLD_TEXT + 'theirs');
  });

  it('409s a new note whose path already exists, and 409s an edit of a deleted file with current null', async () => {
    const { publish } = setup();
    const exists = await publish({ draftId: 'new-x', target: 'site', path: EXISTING, baseSha: null, text: NEW_TEXT });
    expect(exists.status).toBe(409);
    expect(((await exists.json()) as PublishConflict).current?.text).toBe(OLD_TEXT);

    const gone = await publish({ draftId: 'gone', target: 'site', path: 'src/content/blog/gone.md', baseSha: 'c'.repeat(40), text: NEW_TEXT });
    expect(gone.status).toBe(409);
    expect(((await gone.json()) as PublishConflict).current).toBeNull();
  });

  it('422s invalid front matter, a bad path and a duplicate id', async () => {
    const { fake, publish } = setup();
    const bad = await publish({ draftId: 'new-x', target: 'site', path: 'src/content/blog/x.md', baseSha: null, text: '---\ntitle: X\ndate: 2026-12-08\ntags: [cooking]\n---\n' });
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ error: 'invalid', message: expect.stringMatching(/tags/) as string });

    const path = await publish({ draftId: 'new-x', target: 'site', path: 'src/pages/index.astro', baseSha: null, text: NEW_TEXT });
    expect(path.status).toBe(422);

    const dup = await publish({ draftId: 'new-x', target: 'site', path: 'src/content/blog/taken-slug.md', baseSha: null, text: NEW_TEXT.replace('summary', 'slug: taken-slug\nsummary') });
    expect(dup.status).toBe(422);
    expect(((await dup.json()) as { message: string }).message).toMatch(/taken-slug.*legacy\.mdx/);
    expect(fake.writes).toHaveLength(0);
  });

  it('400s a malformed request', async () => {
    const { publish } = setup();
    expect((await publish({ draftId: '../x', target: 'site', path: EXISTING, baseSha: null, text: '' })).status).toBe(400);
    expect((await publish({ draftId: 'x', target: 'prod', path: EXISTING, baseSha: null, text: '' })).status).toBe(400);
  });

  it('still returns the commit when the dispatch fails', async () => {
    const { fake, publish } = setup();
    fake.octokit.rest.actions.createWorkflowDispatch.mockRejectedValueOnce(httpError(403));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await publish({ draftId: 'new-x', target: 'site', path: 'src/content/blog/brand-new.md', baseSha: null, text: NEW_TEXT });
    errors.mockRestore();
    expect(res.status).toBe(200);
    const r = (await res.json()) as PublishResult;
    expect(r.deploy).toBeUndefined();
    expect(r.deployError).toBeTruthy();
  });
});

describe('POST /api/publish, target site on master', () => {
  it('correlates the prod deploy by commit sha and does not dispatch', async () => {
    const { fake, publish } = setup('master');
    const res = await publish({ draftId: 'new-x', target: 'site', path: 'src/content/blog/brand-new.md', baseSha: null, text: NEW_TEXT });
    const r = (await res.json()) as PublishResult;
    expect(r.branch).toBe('master');
    expect(r.deploy).toEqual({ environment: 'prod', correlation: `sha:${r.commitSha}` });
    expect(r.liveUrl).toBe('https://jussiroine.com/2026/12/brand-new');
    expect(fake.dispatches).toHaveLength(0);
  });
});

describe('POST /api/publish, target dev', () => {
  it('resets editor/<id> to the branch head, commits there and dispatches it to dev', async () => {
    const { fake, drafts, index, publish } = setup();
    // A stale preview branch from an earlier publish.
    fake.refs.set('editor/old-note', 'f'.repeat(40));
    const head = fake.refs.get('refresh/notes')!;
    await drafts.put({ id: 'old-note', path: EXISTING, baseSha: blobSha(OLD_TEXT), text: OLD_TEXT, title: 'Old note', updatedAt: '2026-12-08T11:00:00.000Z' });

    const text = OLD_TEXT.replace('Body.', 'Preview body.');
    const res = await publish({ draftId: 'old-note', target: 'dev', path: EXISTING, baseSha: blobSha(OLD_TEXT), text });
    expect(res.status).toBe(200);
    const r = (await res.json()) as PublishResult;
    expect(r).toMatchObject({
      target: 'dev',
      branch: 'editor/old-note',
      deploy: { environment: 'dev', correlation: 'be-0123456789ab' },
      liveUrl: 'https://blackhole-dev.azurewebsites.net/2025/05/old-note',
    });
    expect(fake.octokit.rest.git.updateRef).toHaveBeenCalledWith(expect.objectContaining({ ref: 'heads/editor/old-note', sha: head, force: true }));
    expect(fake.fileAt('editor/old-note', EXISTING)?.text).toBe(text);
    expect(fake.refs.get('refresh/notes')).toBe(head); // site branch untouched
    expect(fake.dispatches[0]).toMatchObject({ ref: 'editor/old-note', inputs: { environment: 'dev', correlation: 'be-0123456789ab' } });
    expect(index.invalidate).not.toHaveBeenCalled();

    const d = await drafts.get('old-note');
    expect(d?.baseSha).toBe(blobSha(OLD_TEXT));
    expect(d?.lastPublish).toEqual(r);
  });

  it('creates the preview branch for a new note', async () => {
    const { fake, publish } = setup();
    const res = await publish({ draftId: 'new-x', target: 'dev', path: 'src/content/blog/brand-new.md', baseSha: null, text: NEW_TEXT });
    expect(res.status).toBe(200);
    expect(fake.octokit.rest.git.createRef).toHaveBeenCalledWith(expect.objectContaining({ ref: 'refs/heads/editor/brand-new' }));
    expect(fake.fileAt('editor/brand-new', 'src/content/blog/brand-new.md')?.text).toBe(NEW_TEXT);
  });
});

describe('GET /api/deploys/:correlation', () => {
  const cfg = loadConfig({ GITHUB_BRANCH: 'master', DEPLOY_WORKFLOW: 'deploy-azure-webapp.yml' });
  const commit = 'd'.repeat(40);
  const runs = [
    { id: 1, event: 'workflow_dispatch', display_title: 'Deploy editor/x to dev [be-aaaaaaaaaaaa]', head_sha: 'e'.repeat(40), status: 'completed', conclusion: 'success', html_url: 'https://github.com/o/r/actions/runs/1' },
    { id: 2, event: 'push', display_title: 'Deploy master to prod', head_sha: commit, status: 'in_progress', conclusion: null, html_url: 'https://github.com/o/r/actions/runs/2' },
  ];
  const jobs = {
    1: [
      { name: 'build', status: 'completed', conclusion: 'success', steps: [
        { name: 'Set up job', status: 'completed', conclusion: 'success' },
        { name: 'Build', status: 'completed', conclusion: 'success' },
        { name: 'Post Use Node.js 24', status: 'completed', conclusion: 'success' },
      ] },
      { name: 'deploy', status: 'completed', conclusion: 'success', steps: [{ name: 'Deploy', status: 'completed', conclusion: 'success' }] },
    ],
    2: [
      { name: 'build', status: 'in_progress', conclusion: null, steps: [{ name: 'Install dependencies', status: 'in_progress', conclusion: null }] },
      { name: 'deploy', status: 'queued', conclusion: null, steps: [] },
    ],
  } as Record<number, unknown[]>;

  const listWorkflowRuns = vi.fn(async (p: { head_sha?: string; event?: string }) => ({
    data: {
      workflow_runs: runs.filter((r) => (!p.head_sha || r.head_sha === p.head_sha) && (!p.event || r.event === p.event)),
    },
  }));
  const gh = {
    octokit: { rest: { actions: { listWorkflowRuns, listJobsForWorkflowRun: async ({ run_id }: { run_id: number }) => ({ data: { jobs: jobs[run_id] } }) } } },
    owner: 'o',
    repo: 'r',
  } as unknown as GitHubClient;
  const app = new Hono().route('/api/deploys', deployRoutes({ get: async () => gh }, cfg));
  const get = async (c: string) => {
    const res = await app.request(`/api/deploys/${encodeURIComponent(c)}`);
    return { status: res.status, body: (await res.json()) as DeployStatus };
  };

  it('finds a dispatched run by the correlation in its name, without bookkeeping steps', async () => {
    const { body } = await get('be-aaaaaaaaaaaa');
    expect(body).toEqual({
      correlation: 'be-aaaaaaaaaaaa',
      status: 'completed',
      conclusion: 'success',
      runUrl: 'https://github.com/o/r/actions/runs/1',
      steps: [
        { name: 'Build', status: 'completed', conclusion: 'success', job: 'build' },
        { name: 'Deploy', status: 'completed', conclusion: 'success', job: 'deploy' },
      ],
    });
    expect(listWorkflowRuns).toHaveBeenLastCalledWith(expect.objectContaining({ workflow_id: 'deploy-azure-webapp.yml', event: 'workflow_dispatch' }));
  });

  it('finds a prod push run by commit sha; a job without steps shows as one step', async () => {
    const { body } = await get(`sha:${commit}`);
    expect(body).toMatchObject({ status: 'in_progress', conclusion: null, runUrl: 'https://github.com/o/r/actions/runs/2' });
    expect(body.steps).toEqual([
      { name: 'Install dependencies', status: 'in_progress', conclusion: null, job: 'build' },
      { name: 'deploy', status: 'queued', conclusion: null, job: 'deploy' },
    ]);
    expect(listWorkflowRuns).toHaveBeenLastCalledWith(expect.objectContaining({ head_sha: commit }));
  });

  it('is pending until the run appears', async () => {
    expect((await get('be-bbbbbbbbbbbb')).body).toEqual({ correlation: 'be-bbbbbbbbbbbb', status: 'pending', steps: [] });
  });

  it('400s a malformed correlation', async () => {
    for (const c of ['sha:xyz', 'a b', 'x', '[be]']) expect((await get(c)).status).toBe(400);
  });
});
