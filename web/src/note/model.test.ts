import { describe, expect, it } from 'vitest';
import { hunks, isValidNotePath, lineDiff, noteIdFor, pathFor, slugify, urlPathFor, validate } from './model';
import { pickLocal, type LocalDraft } from './localDrafts';

describe('paths and ids', () => {
  it('slugifies titles like the site', () => {
    expect(slugify('Hello: a "quoted" note')).toBe('hello-a-quoted-note');
    expect(pathFor(slugify('Hyvää joulua 2026'), 'md')).toBe('src/content/blog/hyvää-joulua-2026.md');
  });
  it('takes the id from slug, else the file name', () => {
    expect(noteIdFor('src/content/blog/Foo Bar.mdx', {})).toBe('foo-bar');
    expect(noteIdFor('src/content/blog/foo.md', { slug: ' legacy-slug ' })).toBe('legacy-slug');
  });
  it('accepts only note paths', () => {
    expect(isValidNotePath('src/content/blog/a-note.md')).toBe(true);
    expect(isValidNotePath('src/content/blog/hyvää-joulua.mdx')).toBe(true);
    expect(isValidNotePath('src/content/blog/.md')).toBe(false);
    expect(isValidNotePath('src/content/blog/Upper.md')).toBe(false);
    expect(isValidNotePath('src/content/blog/../x.md')).toBe(false);
    expect(isValidNotePath('src/pages/x.md')).toBe(false);
  });
  it('builds the canonical URL in UTC', () => {
    expect(urlPathFor('2026-12-08', 'x')).toBe('/2026/12/x');
    expect(urlPathFor('', 'x')).toBe('');
  });
});

describe('validate', () => {
  it('passes a minimal note', () => {
    expect(validate({ title: 'T', date: '2026-12-08' })).toEqual([]);
  });
  it('names the field of each problem', () => {
    const issues = validate({ title: '', date: 'soon', tags: ['nope'] });
    expect(issues.some((i) => i.field === 'title')).toBe(true);
    expect(issues.some((i) => i.field === 'date')).toBe(true);
    expect(issues.some((i) => i.field === 'tags')).toBe(true);
  });
  it('accepts an updated date and rejects one that is not a date', () => {
    expect(validate({ title: 'T', date: '2014-03-12', updated: '2026-12-17' })).toEqual([]);
    const issues = validate({ title: 'T', date: '2014-03-12', updated: 'later' });
    expect(issues).toEqual([{ field: 'updated', message: 'Not a date (use YYYY-MM-DD)' }]);
  });

  it('accepts freshness fields and rejects an unknown status or a bad review date', () => {
    expect(
      validate({ title: 'T', date: '2014-03-12', freshness: 'historical', reviewed: '2026-12-17', freshnessNote: 'written for SharePoint 2013' }),
    ).toEqual([]);
    expect(validate({ title: 'T', date: '2014-03-12', freshness: 'stale' })).toEqual([
      { field: 'freshness', message: 'Use current, partly-outdated, historical or superseded' },
    ]);
    expect(validate({ title: 'T', date: '2014-03-12', freshness: 'current', reviewed: 'soon' })).toEqual([
      { field: 'reviewed', message: 'Not a date (use YYYY-MM-DD)' },
    ]);
  });
  it('requires title and date', () => {
    const fields = validate({}).map((i) => i.field);
    expect(fields).toContain('title');
    expect(fields).toContain('date');
  });
});

describe('lineDiff', () => {
  it('aligns changed lines', () => {
    const d = lineDiff('a\nb\nc\nd', 'a\nB\nc\nd\ne');
    expect(d.filter((l) => l.kind !== 'same')).toEqual([
      { kind: 'yours', text: 'B' },
      { kind: 'theirs', text: 'b' },
      { kind: 'yours', text: 'e' },
    ]);
    expect(d.filter((l) => l.kind !== 'yours').map((l) => l.text).join('\n')).toBe('a\nb\nc\nd');
    expect(d.filter((l) => l.kind !== 'theirs').map((l) => l.text).join('\n')).toBe('a\nB\nc\nd\ne');
  });
  it('groups far-apart changes into hunks', () => {
    const a = Array.from({ length: 40 }, (_, i) => `l${i}`);
    const b = [...a];
    b[2] = 'x';
    b[30] = 'y';
    const h = hunks(lineDiff(a.join('\n'), b.join('\n')));
    expect(h).toHaveLength(2);
    expect(h[0]!.start).toBe(1);
  });
});

describe('pickLocal', () => {
  const local = (over: Partial<LocalDraft>): LocalDraft => ({ id: 'x', path: 'p', baseSha: null, text: 'local', title: '', savedAt: '2026-12-08T10:00:00Z', synced: false, ...over });
  it('uses an unsynced local copy when the server has none', () => {
    expect(pickLocal(local({}), undefined)?.text).toBe('local');
  });
  it('prefers the server unless the local copy is newer and different', () => {
    expect(pickLocal(local({}), { text: 'server', updatedAt: '2026-12-08T11:00:00Z' })).toBeUndefined();
    expect(pickLocal(local({}), { text: 'server', updatedAt: '2026-12-08T09:00:00Z' })?.text).toBe('local');
    expect(pickLocal(local({ text: 'same' }), { text: 'same', updatedAt: '2026-12-08T09:00:00Z' })).toBeUndefined();
    expect(pickLocal(local({ synced: true }), undefined)).toBeUndefined();
  });
});
