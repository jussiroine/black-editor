/** Pure helpers for the note editor: paths and ids, validation, a line diff. No React, no DOM. */
import { slug as githubSlug } from 'github-slugger';
import { z } from 'zod';
import { blogSchema } from '@vendor/content.schema';
import { notePath } from '@vendor/utils/notes-core';
import type { NoteExt } from '@shared/types';

export const NOTES_DIR = 'src/content/blog';
export const SUMMARY_MAX = 180;

const schema = blogSchema(z);

/** File-name slug for a title, like the site's glob loader (github-slugger). */
export const slugify = (title: string) => githubSlug(title.trim());

export const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
export const extOf = (path: string): NoteExt => (/\.mdx$/i.test(path) ? 'mdx' : 'md');
export const stemOf = (path: string) => fileName(path).replace(/\.(md|mdx)$/i, '');
export const pathFor = (stem: string, ext: NoteExt) => `${NOTES_DIR}/${stem}.${ext}`;

/** The site's entry id: front-matter `slug`, else the slugified file name. */
export function noteIdFor(path: string, data: Record<string, unknown>): string {
  const s = typeof data.slug === 'string' ? data.slug.trim() : '';
  return s || githubSlug(stemOf(path));
}

/** A path the server will accept for a note. */
export function isValidNotePath(path: string): boolean {
  return new RegExp(`^${NOTES_DIR}/[\\p{Ll}\\p{Lo}\\p{N}][\\p{Ll}\\p{Lo}\\p{N}._-]*\\.(md|mdx)$`, 'u').test(path);
}

/** YYYY-MM-DD → canonical /yyyy/mm/id, or '' for a bad date. */
export function urlPathFor(date: string, id: string): string {
  const d = parseDate(date);
  return d && id ? notePath(d, id) : '';
}

export function parseDate(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? `${value.trim()}T00:00:00Z` : value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Front-matter date as YYYY-MM-DD (UTC), or ''. */
export function isoDay(value: unknown): string {
  return parseDate(value)?.toISOString().slice(0, 10) ?? '';
}

export const todayUtc = () => new Date().toISOString().slice(0, 10);

export function newDraftId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `new-${[...bytes].map((b) => (b % 36).toString(36)).join('')}`;
}
export const isNewDraftId = (id: string) => id.startsWith('new-');

export interface Issue {
  /** Front-matter key, or '' for the whole block. */
  field: string;
  message: string;
}

/** What the site build would reject, plus a few things the editor insists on before publishing. */
export function validate(data: Record<string, unknown>): Issue[] {
  const issues: Issue[] = [];
  const result = schema.safeParse(data);
  if (!result.success) {
    for (const i of result.error.issues) {
      const field = String(i.path[0] ?? '');
      issues.push({ field, message: friendly(field, i.message) });
    }
  }
  if (typeof data.title === 'string' && !data.title.trim()) issues.push({ field: 'title', message: 'Give the note a title' });
  if (data.date !== undefined && !parseDate(data.date)) issues.push({ field: 'date', message: 'Not a date (use YYYY-MM-DD)' });
  for (const field of ['updated', 'reviewed'] as const)
    if (data[field] !== undefined && data[field] !== '' && !parseDate(data[field])) issues.push({ field, message: 'Not a date (use YYYY-MM-DD)' });
  return dedupe(issues);
}

function friendly(field: string, message: string): string {
  if (field === 'title' && /required|received undefined/i.test(message)) return 'A title is required';
  if (field === 'date' && /required|received undefined|Invalid date/i.test(message)) return 'A date is required (YYYY-MM-DD)';
  if ((field === 'updated' || field === 'reviewed') && /Invalid date|expected date/i.test(message)) return 'Not a date (use YYYY-MM-DD)';
  if (field === 'freshness' && /option|enum/i.test(message)) return 'Use current, partly-outdated, historical or superseded';
  if (field === 'tags' && /option|enum/i.test(message)) return 'Unknown topic; pick from the topic list';
  return message;
}

function dedupe(issues: Issue[]): Issue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const k = `${i.field}\u0000${i.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------- Line diff (for the publish conflict view) ----------

export type DiffLine = { kind: 'same' | 'theirs' | 'yours'; text: string };

/** Line diff of theirs → yours (LCS on the lines between the common head and tail). */
export function lineDiff(theirs: string, yours: string): DiffLine[] {
  const a = theirs.split('\n');
  const b = yours.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const out: DiffLine[] = a.slice(0, head).map((text) => ({ kind: 'same', text }));

  if (x.length * y.length > 4_000_000) {
    // Too big to align line by line: show it as a replaced block.
    out.push(...x.map((text) => ({ kind: 'theirs' as const, text })), ...y.map((text) => ({ kind: 'yours' as const, text })));
  } else {
    const w = y.length + 1;
    const lcs = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        lcs[i * w + j] = x[i] === y[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        out.push({ kind: 'same', text: x[i]! });
        i++;
        j++;
      } else if (j < y.length && (i === x.length || lcs[i * w + j + 1]! >= lcs[(i + 1) * w + j]!)) {
        out.push({ kind: 'yours', text: y[j++]! });
      } else {
        out.push({ kind: 'theirs', text: x[i++]! });
      }
    }
  }
  out.push(...a.slice(a.length - tail).map((text) => ({ kind: 'same' as const, text })));
  return out;
}

export type Hunk = { start: number; lines: DiffLine[] };

/** Changed lines with `context` unchanged lines around them; far-apart changes become separate hunks. */
export function hunks(diff: DiffLine[], context = 2): Hunk[] {
  const keep = diff.map(() => false);
  diff.forEach((d, i) => {
    if (d.kind === 'same') return;
    for (let k = Math.max(0, i - context); k <= Math.min(diff.length - 1, i + context); k++) keep[k] = true;
  });
  const out: Hunk[] = [];
  let line = 0;
  diff.forEach((d, i) => {
    if (d.kind !== 'yours') line++;
    if (!keep[i]) return;
    const last = out[out.length - 1];
    if (last && keep[i - 1]) last.lines.push(d);
    else out.push({ start: line, lines: [d] });
  });
  return out;
}
