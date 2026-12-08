import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import YAML from 'yaml';
import { z } from 'zod';
import { blogSchema } from '@vendor/content.schema';
import { notePath } from '@vendor/utils/notes-core';
import type { DeployStatus, PublishConflict, PublishResult, PublishTarget } from '@shared/types';
import type { AppEnv } from './auth';
import type { Config } from './config';
import { describeIssues, DRAFT_ID, GIT_SHA, MAX_NOTE_BYTES, type DraftStore } from './drafts';
import type { GitHubClient } from './github';
import { NOTES_DIR, noteId, splitFrontMatter, type NotesIndex } from './notes-index';

const schema = blogSchema(z);

/** Any note file name on the branch (edits). */
const EXISTING_PATH = new RegExp(`^${NOTES_DIR}/[A-Za-z0-9][A-Za-z0-9_-]*(?:\\.[A-Za-z0-9_-]+)*\\.mdx?$`);
/** A new note's file: lowercase kebab-case slug. */
const NEW_PATH = new RegExp(`^${NOTES_DIR}/[a-z0-9]+(?:-[a-z0-9]+)*\\.mdx?$`);
const NEW_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 'sha:<commit>' for a prod push deploy, else an id the server generated for a dispatch. */
export const CORRELATION = /^(?:sha:[0-9a-f]{40}|[A-Za-z0-9_-]{6,64})$/;
export const newCorrelation = () => `be-${randomBytes(6).toString('hex')}`;

export class InvalidNote extends Error {}

export interface ValidNote {
  id: string;
  title: string;
  date: Date;
}

/** Check the path and the front matter against the site schema. Throws InvalidNote listing the problems. */
export function validateNote(path: string, text: string, isNew: boolean): ValidNote {
  if (!(isNew ? NEW_PATH : EXISTING_PATH).test(path)) {
    throw new InvalidNote(
      isNew
        ? `Path must be ${NOTES_DIR}/<slug>.md or .mdx, with a lowercase slug of letters, digits and hyphens`
        : `Path must be a .md or .mdx file in ${NOTES_DIR}`,
    );
  }
  const { frontMatter } = splitFrontMatter(text);
  if (!frontMatter.trim()) throw new InvalidNote('The note has no front matter');
  const doc = YAML.parseDocument(frontMatter);
  if (doc.errors.length) throw new InvalidNote(`YAML: ${doc.errors.map((e) => e.message.split('\n')[0]).join('; ')}`);
  const data: unknown = doc.toJS();
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new InvalidNote('Front matter is not a mapping');

  const r = schema.safeParse(data);
  if (!r.success) throw new InvalidNote(r.error.issues.map((i: z.core.$ZodIssue) => `${i.path.join('.') || 'front matter'}: ${i.message}`).join('; '));
  if (Number.isNaN(r.data.date.getTime())) throw new InvalidNote('date: Invalid date');

  const id = noteId(path.slice(NOTES_DIR.length + 1), data as Record<string, unknown>);
  if (!DRAFT_ID.test(id) || (isNew && !NEW_ID.test(id))) {
    throw new InvalidNote(`slug "${id}" must be lowercase letters, digits and hyphens`);
  }
  return { id, title: r.data.title, date: r.data.date };
}

const publishSchema = z.object({
  draftId: z.string().regex(DRAFT_ID, 'invalid draft id'),
  target: z.enum(['dev', 'site']),
  path: z.string().max(300),
  baseSha: z.string().regex(GIT_SHA, 'expected a git SHA').nullable(),
  text: z.string().refine((t) => Buffer.byteLength(t, 'utf8') <= MAX_NOTE_BYTES, 'text is too large'),
  message: z.string().trim().min(1).max(500).optional(),
});

/** The notes index (the part publishing needs). NotesIndexCache implements it. */
export interface IndexSource {
  get(gh: GitHubClient): Promise<Pick<NotesIndex, 'headSha' | 'texts'>>;
  invalidate(): void;
}

export interface PublishDeps {
  cfg: Config;
  github: { get(): Promise<GitHubClient> };
  index: IndexSource;
  drafts: DraftStore;
  now?: () => Date;
  correlationId?: () => string;
}

type CurrentFile = { sha: string; text: string } | null;

const statusOf = (err: unknown) => (err as { status?: number }).status;

/** The file at a ref, or null when it does not exist. */
async function currentFile(gh: GitHubClient, path: string, ref: string): Promise<CurrentFile> {
  try {
    const { data } = await gh.octokit.rest.repos.getContent({ owner: gh.owner, repo: gh.repo, path, ref });
    if (Array.isArray(data) || data.type !== 'file') throw new InvalidNote(`${path} is not a file`);
    let text: string;
    if (data.encoding === 'base64' && data.content) {
      text = Buffer.from(data.content, 'base64').toString('utf8');
    } else {
      // Over 1 MB the contents API omits the content.
      const blob = await gh.octokit.rest.git.getBlob({ owner: gh.owner, repo: gh.repo, file_sha: data.sha });
      text = Buffer.from(blob.data.content, blob.data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    }
    return { sha: data.sha, text };
  } catch (err) {
    if (statusOf(err) === 404) return null;
    throw err;
  }
}

class Conflict extends Error {
  constructor(public current: CurrentFile) {
    super(current ? 'The note changed on the branch since this edit started' : 'The note was deleted on the branch');
  }
}

/** Commit one file with the contents API; sha guards against overwriting a newer version. */
async function writeFile(
  gh: GitHubClient,
  cfg: Config,
  p: { path: string; text: string; branch: string; sha?: string; message: string },
) {
  const { data } = await gh.octokit.rest.repos.createOrUpdateFileContents({
    owner: gh.owner,
    repo: gh.repo,
    path: p.path,
    branch: p.branch,
    message: p.message,
    content: Buffer.from(p.text, 'utf8').toString('base64'),
    ...(p.sha ? { sha: p.sha } : {}),
    ...(cfg.commitAuthor ? { author: cfg.commitAuthor, committer: cfg.commitAuthor } : {}),
  });
  const commitSha = data.commit.sha;
  const blobSha = data.content?.sha;
  if (!commitSha || !blobSha) throw new Error('GitHub returned no commit');
  return { commitSha, blobSha };
}

/** Point refs/heads/<branch> at sha, creating the branch if needed (force: it is the editor's own). */
async function resetBranch(gh: GitHubClient, branch: string, sha: string): Promise<void> {
  try {
    await gh.octokit.rest.git.updateRef({ owner: gh.owner, repo: gh.repo, ref: `heads/${branch}`, sha, force: true });
  } catch (err) {
    if (statusOf(err) !== 422 && statusOf(err) !== 404) throw err;
    await gh.octokit.rest.git.createRef({ owner: gh.owner, repo: gh.repo, ref: `refs/heads/${branch}`, sha });
  }
}

/**
 * Publish a note: validate, check for conflicts, commit, trigger the deploy, then
 * record the publish on the draft. See PublishTarget in shared/types.ts.
 */
export async function publishNote(deps: PublishDeps, req: z.infer<typeof publishSchema>): Promise<PublishResult> {
  const { cfg } = deps;
  const isNew = req.baseSha === null;
  const note = validateNote(req.path, req.text, isNew);

  const gh = await deps.github.get();
  const idx = await deps.index.get(gh);
  const other = idx.texts.get(note.id);
  if (other && other.path !== req.path) throw new InvalidNote(`Another note already uses the id "${note.id}" (${other.path})`);

  const target: PublishTarget = req.target;
  // 'dev' writes onto a fresh copy of the site branch head; 'site' writes to the branch itself.
  let branch = cfg.branch;
  let readRef = cfg.branch;
  if (target === 'dev') {
    const { data } = await gh.octokit.rest.git.getRef({ owner: gh.owner, repo: gh.repo, ref: `heads/${cfg.branch}` });
    readRef = data.object.sha;
    branch = `editor/${note.id}`;
  }

  const current = await currentFile(gh, req.path, readRef);
  if ((current?.sha ?? null) !== req.baseSha) throw new Conflict(current);

  const title = note.title.replace(/\s+/g, ' ').trim();
  const message = req.message ?? `${isNew ? 'Note' : 'Update'}: ${title}`;

  if (target === 'dev') await resetBranch(gh, branch, readRef);

  let written: { commitSha: string; blobSha: string };
  try {
    written = await writeFile(gh, cfg, { path: req.path, text: req.text, branch, sha: current?.sha, message });
  } catch (err) {
    // 409: sha is stale; 422: sha missing for a file that now exists. Report the newer file.
    if (statusOf(err) === 409 || statusOf(err) === 422) {
      const now = await currentFile(gh, req.path, branch);
      if ((now?.sha ?? null) !== req.baseSha) throw new Conflict(now);
    }
    throw err;
  }
  if (target === 'site') deps.index.invalidate();

  const prodPush = target === 'site' && cfg.branch === 'master';
  const liveUrl = (prodPush ? cfg.prodSiteUrl : cfg.devSiteUrl) + notePath(note.date, note.id);
  const result: PublishResult = {
    target,
    branch,
    commitSha: written.commitSha,
    blobSha: written.blobSha,
    path: req.path,
    at: (deps.now?.() ?? new Date()).toISOString(),
    liveUrl,
  };

  if (prodPush) {
    // The push to master runs the prod deploy; find it by its head commit.
    result.deploy = { environment: 'prod', correlation: `sha:${written.commitSha}` };
  } else {
    const correlation = (deps.correlationId ?? newCorrelation)();
    try {
      await gh.octokit.rest.actions.createWorkflowDispatch({
        owner: gh.owner,
        repo: gh.repo,
        workflow_id: cfg.deployWorkflow,
        ref: branch,
        inputs: { environment: 'dev', correlation },
      });
      result.deploy = { environment: 'dev', correlation };
    } catch (err) {
      // The commit stands; report that no deploy started.
      console.error('[publish] workflow dispatch failed:', statusOf(err) ?? '', (err as Error).message);
      result.deployError = 'The commit was made, but the deploy workflow could not be started';
    }
  }

  try {
    const draft = await deps.drafts.get(req.draftId);
    if (draft) {
      draft.lastPublish = result;
      if (target === 'site') {
        draft.baseSha = result.blobSha;
        draft.path = result.path;
      }
      await deps.drafts.put(draft);
    }
  } catch (err) {
    console.error('[publish] draft update failed:', (err as Error).message);
  }
  return result;
}

/** POST /api/publish */
export function publishRoutes(deps: PublishDeps) {
  const r = new Hono<AppEnv>();
  r.post(
    '/',
    bodyLimit({ maxSize: MAX_NOTE_BYTES + 64 * 1024, onError: (c) => c.json({ error: 'too-large' }, 413) }),
    async (c) => {
      const parsed = publishSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: 'invalid', message: describeIssues(parsed.error) }, 400);
      try {
        return c.json<PublishResult>(await publishNote(deps, parsed.data));
      } catch (err) {
        if (err instanceof InvalidNote) return c.json({ error: 'invalid', message: err.message }, 422);
        if (err instanceof Conflict) {
          return c.json<PublishConflict>({ error: 'conflict', message: err.message, current: err.current }, 409);
        }
        throw err;
      }
    },
  );
  return r;
}

// ---------- Deploy status ----------

type RunStatus = DeployStatus['status'];
const runStatus = (s: string | null | undefined): RunStatus =>
  s === 'in_progress' || s === 'completed' ? s : 'queued';

/** GitHub's bookkeeping steps, left out of the live list. */
const HIDDEN_STEP = /^(?:Set up job|Complete job|Post .*)$/;

/** Status of the deploy run a publish triggered, found by head commit (prod push) or by the id in its run name. */
export async function deployStatus(gh: GitHubClient, cfg: Config, correlation: string): Promise<DeployStatus> {
  const base = { owner: gh.owner, repo: gh.repo, workflow_id: cfg.deployWorkflow };
  let run: { id: number; status: string | null; conclusion: string | null; html_url: string } | undefined;
  if (correlation.startsWith('sha:')) {
    const { data } = await gh.octokit.rest.actions.listWorkflowRuns({ ...base, head_sha: correlation.slice(4), per_page: 20 });
    run = data.workflow_runs.find((r) => r.event === 'push') ?? data.workflow_runs[0];
  } else {
    const { data } = await gh.octokit.rest.actions.listWorkflowRuns({ ...base, event: 'workflow_dispatch', per_page: 50 });
    run = data.workflow_runs.find((r) => (r.display_title ?? '').includes(`[${correlation}]`));
  }
  if (!run) return { correlation, status: 'pending', steps: [] };

  const { data } = await gh.octokit.rest.actions.listJobsForWorkflowRun({ owner: gh.owner, repo: gh.repo, run_id: run.id, per_page: 30 });
  const steps: DeployStatus['steps'] = [];
  for (const job of data.jobs) {
    const own = (job.steps ?? []).filter((s) => !HIDDEN_STEP.test(s.name));
    if (!own.length) steps.push({ name: job.name, status: job.status, conclusion: job.conclusion ?? null, job: job.name });
    for (const s of own) steps.push({ name: s.name, status: s.status, conclusion: s.conclusion ?? null, job: job.name });
  }
  return {
    correlation,
    status: runStatus(run.status),
    conclusion: (run.conclusion as DeployStatus['conclusion']) ?? null,
    runUrl: run.html_url,
    steps,
  };
}

/** GET /api/deploys/:correlation */
export function deployRoutes(github: { get(): Promise<GitHubClient> }, cfg: Config) {
  const r = new Hono<AppEnv>();
  r.get('/:correlation', async (c) => {
    const correlation = c.req.param('correlation');
    if (!CORRELATION.test(correlation)) return c.json({ error: 'invalid', message: 'Invalid correlation id' }, 400);
    c.header('Cache-Control', 'no-store');
    return c.json<DeployStatus>(await deployStatus(await github.get(), cfg, correlation));
  });
  return r;
}
