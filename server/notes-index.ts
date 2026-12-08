import { slug as githubSlug } from 'github-slugger';
import YAML from 'yaml';
import { z } from 'zod';
import { blogSchema } from '@vendor/content.schema';
import { firstSentence, notePath, readingMinutes, wordCount } from '@vendor/utils/notes-core';
import type { NoteExt, NoteSummary } from '@shared/types';
import type { GitHubClient } from './github';

export const NOTES_DIR = 'src/content/blog';

const schema = blogSchema(z);

export interface SplitFile {
  /** Raw YAML between the --- fences, or '' when the file has no front matter. */
  frontMatter: string;
  body: string;
}

const FENCE = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)/;

export function splitFrontMatter(text: string): SplitFile {
  const m = FENCE.exec(text);
  if (!m) return { frontMatter: '', body: text.replace(/^﻿/, '') };
  return { frontMatter: m[1] ?? '', body: text.slice(m[0].length) };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The site's entry id: front-matter `slug`, else the file name slugified (Astro's glob loader rule). */
export function noteId(fileName: string, data: Record<string, unknown>): string {
  const s = str(data.slug)?.trim();
  if (s) return s;
  return githubSlug(fileName.replace(/\.(md|mdx)$/i, ''));
}

export interface SiteUrls {
  prodSiteUrl: string;
  devSiteUrl: string;
}

/** Build one index entry from a note file. Never throws: problems go to `issues`. */
export function parseNote(
  file: { path: string; name: string; blobSha: string; text: string },
  urls: SiteUrls,
): NoteSummary {
  const issues: string[] = [];
  const { frontMatter, body } = splitFrontMatter(file.text);

  let data: Record<string, unknown> = {};
  if (!frontMatter) {
    issues.push('No front matter');
  } else {
    try {
      const parsed: unknown = YAML.parse(frontMatter);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
      else issues.push('Front matter is not a mapping');
    } catch (err) {
      issues.push(`YAML: ${(err as Error).message.split('\n')[0]}`);
    }
  }

  const result = schema.safeParse(data);
  for (const i of result.success ? [] : result.error.issues) {
    issues.push(`${i.path.join('.') || 'front matter'}: ${i.message}`);
  }

  // Prefer the validated values; fall back to raw ones so an invalid note still lists sensibly.
  const v = result.success ? result.data : undefined;
  const title = v?.title ?? str(data.title) ?? file.name;
  const rawDate = v?.date ?? (data.date !== undefined ? new Date(String(data.date)) : undefined);
  const date = rawDate && !Number.isNaN(rawDate.getTime()) ? rawDate : undefined;
  const summary = (v ? v.summary : str(data.summary))?.trim() || undefined;
  const description = v ? v.description : str(data.description);
  const tags = v ? [...v.tags] : Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === 'string') : [];
  const draft = v ? v.draft : data.draft === true;

  const id = noteId(file.name, data);
  const urlPath = date ? notePath(date, id) : '';
  const ext: NoteExt = file.name.toLowerCase().endsWith('.mdx') ? 'mdx' : 'md';

  return {
    id,
    path: file.path,
    name: file.name,
    ext,
    blobSha: file.blobSha,
    title,
    date: date ? date.toISOString().slice(0, 10) : '',
    draft,
    tags,
    summary,
    line: summary || firstSentence(description ?? '') || firstSentence(body),
    minutes: readingMinutes(body),
    words: wordCount(body),
    urlPath,
    url: {
      prod: urlPath ? urls.prodSiteUrl + urlPath : '',
      dev: urlPath ? urls.devSiteUrl + urlPath : '',
    },
    issues,
  };
}

/** Newest first, then by title (the site's order). */
export function compareNotes(a: NoteSummary, b: NoteSummary): number {
  return b.date.localeCompare(a.date) || a.title.localeCompare(b.title);
}

// ---------- Fetching from GitHub ----------

const HEAD_QUERY = /* GraphQL */ `
  query ($owner: String!, $name: String!, $ref: String!) {
    repository(owner: $owner, name: $name) {
      ref(qualifiedName: $ref) { target { oid } }
    }
  }
`;

const TREE_QUERY = /* GraphQL */ `
  query ($owner: String!, $name: String!, $expr: String!) {
    repository(owner: $owner, name: $name) {
      object(expression: $expr) {
        ... on Tree { entries { name path type oid } }
      }
    }
  }
`;

interface HeadResult {
  repository: { ref: { target: { oid: string } } | null } | null;
}

interface TreeResult {
  repository: {
    object: { entries?: { name: string; path: string; type: string; oid: string }[] } | null;
  } | null;
}

type BlobsResult = {
  repository: Record<string, { text: string | null; isTruncated: boolean } | null> | null;
};

export class BranchNotFound extends Error {}

export async function fetchHeadSha(gh: GitHubClient, branch: string): Promise<string> {
  const r = await gh.graphql<HeadResult>(HEAD_QUERY, { owner: gh.owner, name: gh.repo, ref: `refs/heads/${branch}` });
  const oid = r.repository?.ref?.target.oid;
  if (!oid) throw new BranchNotFound(`Branch ${branch} not found in ${gh.owner}/${gh.repo}`);
  return oid;
}

export interface NoteFile {
  path: string;
  name: string;
  blobSha: string;
  text: string;
}

/** Blobs per aliased GraphQL query. Batches run in parallel. */
const BLOB_BATCH = 50;
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Texts of blobs by oid: aliased `object(oid:)` lookups, batched; REST for blobs GraphQL withholds. */
export async function fetchBlobTexts(gh: GitHubClient, oids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const batches: string[][] = [];
  for (let i = 0; i < oids.length; i += BLOB_BATCH) batches.push(oids.slice(i, i + BLOB_BATCH));

  await Promise.all(
    batches.map(async (batch) => {
      for (const o of batch) if (!OID.test(o)) throw new Error(`Bad blob oid ${o}`);
      const fields = batch.map((o, i) => `b${i}: object(oid: "${o}") { ... on Blob { text isTruncated } }`).join('\n');
      const r = await gh.graphql<BlobsResult>(
        `query ($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
        { owner: gh.owner, name: gh.repo },
      );
      await Promise.all(
        batch.map(async (oid, i) => {
          const blob = r.repository?.[`b${i}`];
          let text = blob?.text;
          if (text == null || blob?.isTruncated) {
            // GraphQL withholds the text of very large blobs: fetch those over REST.
            const { data } = await gh.octokit.rest.git.getBlob({ owner: gh.owner, repo: gh.repo, file_sha: oid });
            text = Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
          }
          out.set(oid, text);
        }),
      );
    }),
  );
  return out;
}

/**
 * Every .md/.mdx file under src/content/blog at a commit, with its text.
 * One GraphQL query lists the tree (names and blob oids); the texts come from
 * `known` when the blob is unchanged, else from parallel batched GraphQL queries.
 * (A single tree query with every blob's text takes 2-8 s on GitHub's side; this takes ~1 s cold.)
 */
export async function fetchNoteFiles(
  gh: GitHubClient,
  commitSha: string,
  known: ReadonlyMap<string, string> = new Map(),
): Promise<NoteFile[]> {
  const r = await gh.graphql<TreeResult>(TREE_QUERY, { owner: gh.owner, name: gh.repo, expr: `${commitSha}:${NOTES_DIR}` });
  const blobs = (r.repository?.object?.entries ?? []).filter((e) => e.type === 'blob' && /\.(md|mdx)$/i.test(e.name));
  const missing = [...new Set(blobs.map((e) => e.oid).filter((oid) => !known.has(oid)))];
  const fetched = missing.length ? await fetchBlobTexts(gh, missing) : new Map<string, string>();
  return blobs.map((e) => ({
    path: e.path,
    name: e.name,
    blobSha: e.oid,
    text: known.get(e.oid) ?? fetched.get(e.oid) ?? '',
  }));
}

export interface NotesIndex {
  headSha: string;
  notes: NoteSummary[];
  /** Raw file text by note id. */
  texts: Map<string, NoteFile>;
}

/**
 * The note index, cached by the branch head commit. Each read costs one cheap
 * GraphQL call for the head oid; a rebuild runs only when the branch moves,
 * and then fetches only the blobs that changed.
 */
export class NotesIndexCache {
  private current?: NotesIndex;
  private building?: { sha: string; promise: Promise<NotesIndex> };
  private stale = false;

  constructor(
    private branch: string,
    private urls: SiteUrls,
  ) {}

  /** Force a rebuild on the next get(), even if the head looks unchanged (after a publish). Blob texts are kept. */
  invalidate(): void {
    this.stale = true;
    this.building = undefined;
  }

  async get(gh: GitHubClient): Promise<NotesIndex> {
    const head = await fetchHeadSha(gh, this.branch);
    if (this.current?.headSha === head && !this.stale) return this.current;
    this.stale = false;
    if (this.building?.sha !== head) {
      const promise = this.build(gh, head).then(
        (index) => {
          if (this.building?.promise === promise) this.building = undefined;
          this.current = index;
          return index;
        },
        (err: unknown) => {
          if (this.building?.promise === promise) this.building = undefined;
          throw err;
        },
      );
      this.building = { sha: head, promise };
    }
    return this.building.promise;
  }

  private async build(gh: GitHubClient, headSha: string): Promise<NotesIndex> {
    // Blob texts are immutable: reuse the previous index's, so a new commit fetches only changed files.
    const known = new Map<string, string>();
    for (const f of this.current?.texts.values() ?? []) known.set(f.blobSha, f.text);
    const files = await fetchNoteFiles(gh, headSha, known);
    const texts = new Map<string, NoteFile>();
    const notes = files.map((f) => {
      const note = parseNote(f, this.urls);
      if (texts.has(note.id)) note.issues.push(`Duplicate id "${note.id}" (also ${texts.get(note.id)!.path})`);
      else texts.set(note.id, f);
      return note;
    });
    notes.sort(compareNotes);
    return { headSha, notes, texts };
  }
}
