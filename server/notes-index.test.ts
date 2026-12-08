import { describe, expect, it } from 'vitest';
import type { GitHubClient } from './github';
import { compareNotes, fetchNoteFiles, noteId, parseNote, splitFrontMatter } from './notes-index';

const urls = { prodSiteUrl: 'https://jussiroine.com', devSiteUrl: 'https://blackhole-dev.azurewebsites.net' };
const file = (name: string, text: string) => ({ path: `src/content/blog/${name}`, name, blobSha: 'abc', text });

describe('splitFrontMatter', () => {
  it('splits the YAML block from the body', () => {
    expect(splitFrontMatter('---\ntitle: A\n---\nBody\n')).toEqual({ frontMatter: 'title: A', body: 'Body\n' });
  });
  it('handles CRLF and a BOM', () => {
    expect(splitFrontMatter('﻿---\r\ntitle: A\r\n---\r\nBody')).toEqual({ frontMatter: 'title: A', body: 'Body' });
  });
  it('returns the whole text as body without front matter', () => {
    expect(splitFrontMatter('# Hi\n')).toEqual({ frontMatter: '', body: '# Hi\n' });
  });
});

describe('noteId', () => {
  it('prefers front-matter slug', () => expect(noteId('x.mdx', { slug: 'my-slug' })).toBe('my-slug'));
  it('slugifies the file name like the glob loader', () => expect(noteId('Hello World.md', {})).toBe('hello-world'));
});

describe('parseNote', () => {
  it('parses a modern note', () => {
    const n = parseNote(
      file(
        'new-note.md',
        `---\ntitle: "New note"\ndate: 2026-12-08\nsummary: A short summary.\ntags: [security, ai]\n---\n\nFirst sentence here. Second one.\n`,
      ),
      urls,
    );
    expect(n).toMatchObject({
      id: 'new-note',
      title: 'New note',
      date: '2026-12-08',
      draft: false,
      tags: ['security', 'ai'],
      summary: 'A short summary.',
      line: 'A short summary.',
      minutes: 1,
      words: 5,
      ext: 'md',
      urlPath: '/2026/12/new-note',
      url: { prod: 'https://jussiroine.com/2026/12/new-note', dev: 'https://blackhole-dev.azurewebsites.net/2026/12/new-note' },
      issues: [],
    });
  });

  it('parses a legacy note: slug, quoted date, description fallback, extra keys', () => {
    const n = parseNote(
      file(
        'legacy.mdx',
        `---\ntitle: Legacy post\ndate: '2020-03-11'\ndescription: "I share things. More words."\nauthor:\n  name: Jussi\nreadTime: 4 min read\ntags:\n  - microsoft-365\nslug: legacy-slug\nstatus: published\n---\n\nBody text.\n`,
      ),
      urls,
    );
    expect(n).toMatchObject({ id: 'legacy-slug', date: '2020-03-11', line: 'I share things.', tags: ['microsoft-365'], ext: 'mdx', urlPath: '/2020/03/legacy-slug', issues: [] });
  });

  it('falls back to the body for the line and honours draft', () => {
    const n = parseNote(file('d.md', `---\ntitle: D\ndate: "2025-01-02"\ndraft: true\n---\n## Heading\n\nThe body line. Next.\n`), urls);
    expect(n.line).toBe('The body line.');
    expect(n.draft).toBe(true);
  });

  it('reports schema problems instead of throwing', () => {
    const n = parseNote(file('bad.md', `---\ntitle: Bad\ndate: nope\ntags: [unknown-topic]\n---\nx`), urls);
    expect(n.issues.length).toBeGreaterThan(0);
    expect(n.title).toBe('Bad');
    expect(n.date).toBe('');
    expect(n.urlPath).toBe('');
  });

  it('reports broken YAML and a missing front matter', () => {
    expect(parseNote(file('y.md', `---\ntitle: [unclosed\n---\nx`), urls).issues[0]).toMatch(/^YAML/);
    expect(parseNote(file('n.md', `just text`), urls).issues).toContain('No front matter');
  });
});

describe('compareNotes', () => {
  it('sorts newest first, then by title', () => {
    const mk = (title: string, date: string) => parseNote(file(`${title}.md`, `---\ntitle: ${title}\ndate: ${date}\n---\nx`), urls);
    const sorted = [mk('b', '2020-01-01'), mk('a', '2020-01-01'), mk('c', '2024-01-01')].sort(compareNotes);
    expect(sorted.map((n) => n.title)).toEqual(['c', 'a', 'b']);
  });
});

describe('fetchNoteFiles', () => {
  const oid = (n: number) => String(n).padStart(40, '0');
  const fake = () => {
    const queries: string[] = [];
    const graphql = async (query: string) => {
      queries.push(query);
      if (query.includes('entries')) {
        return {
          repository: {
            object: {
              entries: [
                { name: 'a.md', path: 'src/content/blog/a.md', type: 'blob', oid: oid(1) },
                { name: 'b.mdx', path: 'src/content/blog/b.mdx', type: 'blob', oid: oid(2) },
                { name: 'img', path: 'src/content/blog/img', type: 'tree', oid: oid(3) },
                { name: 'notes.txt', path: 'src/content/blog/notes.txt', type: 'blob', oid: oid(4) },
              ],
            },
          },
        };
      }
      const repository: Record<string, unknown> = {};
      for (const m of query.matchAll(/(b\d+): object\(oid: "(\w+)"\)/g)) repository[m[1]!] = { text: `text of ${m[2]}`, isTruncated: false };
      return { repository };
    };
    return { queries, gh: { graphql, owner: 'o', repo: 'r', octokit: {} } as unknown as GitHubClient };
  };

  it('lists md/mdx blobs and fetches their texts', async () => {
    const { gh, queries } = fake();
    const files = await fetchNoteFiles(gh, 'c0ffee');
    expect(files.map((f) => [f.name, f.text])).toEqual([
      ['a.md', `text of ${oid(1)}`],
      ['b.mdx', `text of ${oid(2)}`],
    ]);
    expect(queries).toHaveLength(2);
  });

  it('reuses known blob texts and fetches only the rest', async () => {
    const { gh, queries } = fake();
    const files = await fetchNoteFiles(gh, 'c0ffee', new Map([[oid(1), 'cached']]));
    expect(files[0]!.text).toBe('cached');
    expect(queries[1]).not.toContain(oid(1));
    expect(queries[1]).toContain(oid(2));
  });
});
