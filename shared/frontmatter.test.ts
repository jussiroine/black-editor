/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { blogSchema } from '@vendor/content.schema';
import { join, newNoteText, parseYaml, patch, split, withYaml } from './frontmatter';

// Every note of the site, as raw text (Vite's glob import works in both tsconfigs, unlike node:fs).
const notes = import.meta.glob<string>('../vendor/blackhole/src/content/blog/*.{md,mdx}', { query: '?raw', import: 'default', eager: true });
const files = Object.keys(notes);
const read = (f: string) => notes[f]!;
const schema = blogSchema(z);

/** Lines of `a` and `b` that differ, after removing the common head and tail. */
function changedRegion(a: string, b: string) {
  const x = a.split('\n');
  const y = b.split('\n');
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  return { removed: x.slice(head, x.length - tail), added: y.slice(head, y.length - tail) };
}

describe('split / join', () => {
  it('has notes to test against', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('round-trips every note byte for byte', () => {
    for (const f of files) {
      const text = read(f);
      const parts = split(text);
      expect(join(parts), f).toBe(text);
      expect(parts.before, f).toMatch(/^---\r?\n$/);
      expect(parseYaml(parts.yaml).error, f).toBeUndefined();
    }
  });

  it('keeps BOM, CRLF and odd fences', () => {
    for (const text of [
      '﻿---\r\ntitle: a\r\n---\r\n\r\nBody\r\n',
      '---  \ntitle: a\n---\t\nBody',
      '---\n---\n',
      '---\ntitle: a\n---',
      'No front matter\n---\nat all',
      '---\ntitle: never closed\n',
      '',
    ]) {
      expect(join(split(text))).toBe(text);
    }
  });

  it('puts the blank lines after the fence in `after`, so the body starts with text', () => {
    const p = split('---\ntitle: a\n---\n\nHello\n');
    expect(p).toEqual({ before: '---\n', yaml: 'title: a\n', after: '---\n\n', body: 'Hello\n' });
  });

  it('treats a file without fences as all body', () => {
    const p = split('Hello\n');
    expect(p.before + p.yaml + p.after).toBe('');
    expect(join(withYaml(p, 'title: a\n'))).toBe('---\ntitle: a\n---\n\nHello\n');
  });
});

describe('patch', () => {
  const legacy = files.find((f) => /\ntags:\n {2}- /.test(read(f)) && read(f).includes('\nauthor:'));

  it('changes exactly the tags lines of a legacy post', () => {
    expect(legacy).toBeDefined();
    const text = read(legacy!);
    const parts = split(text);
    const before = parseYaml(parts.yaml).data;
    const tags = [...(before.tags as string[]), 'security'];
    const yaml = patch(parts.yaml, 'tags', tags);
    const { removed, added } = changedRegion(parts.yaml, yaml);
    expect(removed.every((l) => /^tags:|^ {2}- /.test(l))).toBe(true);
    expect(added.every((l) => /^tags:|^ {2}- /.test(l))).toBe(true);
    expect(added.length).toBe(removed.length + 1);
    const after = parseYaml(yaml).data;
    expect(after.tags).toEqual(tags);
    expect({ ...after, tags: before.tags }).toEqual(before); // author, readTime, alt … untouched
    expect(join({ ...parts, yaml }).replace(yaml, parts.yaml)).toBe(text);
  });

  it('patches every note with its own values without changing a byte', () => {
    for (const f of files) {
      const { yaml } = split(read(f));
      const data = parseYaml(yaml).data;
      if (typeof data.draft === 'boolean') expect(patch(yaml, 'draft', data.draft), f).toBe(yaml);
      if (Array.isArray(data.tags)) expect(patch(yaml, 'tags', data.tags as string[]), f).toBe(yaml);
    }
  });

  it('keeps the quoting style of the old value', () => {
    expect(patch("title: 'Old'\ndate: '2020-01-01'\n", 'date', '2021-02-03')).toBe("title: 'Old'\ndate: '2021-02-03'\n");
    expect(patch('title: "Old"\n', 'title', 'New')).toBe('title: "New"\n');
    expect(patch('title: Old\n', 'title', 'New')).toBe('title: New\n');
  });

  it('keeps titles with quotes and colons valid YAML', () => {
    for (const title of [`He said "hi": yes`, "It's: fine", '#1 thing', '- dash', 'yes', '2026-12-08', "a 'b' \"c\""]) {
      for (const start of ["title: 'Old'\n", 'title: Old\n', 'title: "Old"\n', 'title: >-\n  Old\n  folded\n', 'date: 2020-01-01\n']) {
        const yaml = patch(start, 'title', title);
        expect(parseYaml(yaml), `${start} ← ${title}`).toEqual({ data: { ...parseYaml(start).data, title } });
      }
    }
  });

  it('keeps comments, order and unknown keys', () => {
    const src = '# hello\ntitle: A\ndate: 2020-01-01 # first\nauthor:\n  name: J\nreadTime: 2 min\n';
    expect(patch(src, 'date', '2021-01-01')).toBe('# hello\ntitle: A\ndate: 2021-01-01 # first\nauthor:\n  name: J\nreadTime: 2 min\n');
    expect(patch(src, 'title', 'B: c')).toBe('# hello\ntitle: "B: c"\ndate: 2020-01-01 # first\nauthor:\n  name: J\nreadTime: 2 min\n');
  });

  it('inserts a new key at its schema position', () => {
    const src = 'title: A\ndate: 2020-01-01\nauthor: J\ndraft: true\n';
    expect(patch(src, 'summary', 'One line.')).toBe('title: A\ndate: 2020-01-01\nsummary: One line.\nauthor: J\ndraft: true\n');
    expect(patch(src, 'tags', ['ai', 'security'])).toBe('title: A\ndate: 2020-01-01\ntags: [ai, security]\nauthor: J\ndraft: true\n');
    expect(patch('author: J\ndraft: true\n', 'title', 'T')).toBe('author: J\ntitle: T\ndraft: true\n');
    expect(patch('x: 1', 'image', 'https://e/x.png')).toBe('x: 1\nimage: https://e/x.png\n');
  });

  it('removes optional keys when emptied, keeps required ones', () => {
    const src = 'title: A\nsummary: S\ntags:\n  - ai\ndraft: true\n';
    expect(patch(src, 'summary', '')).toBe('title: A\ntags:\n  - ai\ndraft: true\n');
    expect(patch(src, 'tags', [])).toBe('title: A\nsummary: S\ndraft: true\n');
    expect(patch(src, 'draft', undefined)).toBe('title: A\nsummary: S\ntags:\n  - ai\n');
    expect(patch(src, 'title', '')).toBe('title: ""\nsummary: S\ntags:\n  - ai\ndraft: true\n');
    expect(patch(src, 'nope', undefined)).toBe(src);
  });

  it('fills an empty value line', () => {
    expect(patch('title: A\nsummary:\ndraft: true\n', 'summary', 'Now')).toBe('title: A\nsummary: Now\ndraft: true\n');
  });

  it('keeps CRLF', () => {
    expect(patch('title: A\r\ndate: 2020-01-01\r\n', 'title', 'B')).toBe('title: B\r\ndate: 2020-01-01\r\n');
  });

  it('refuses YAML that does not parse', () => {
    expect(() => patch('title: [a\n', 'title', 'x')).toThrow();
  });
});

describe('newNoteText', () => {
  it('writes the site template', () => {
    const text = newNoteText({ title: 'Hello: world', date: '2026-12-08', tags: ['security'] });
    expect(text).toBe('---\ntitle: "Hello: world"\ndate: 2026-12-08\ntags: [security]\n---\n\n');
    const { data } = parseYaml(split(text).yaml);
    expect(schema.safeParse(data).success).toBe(true);
  });

  it('accepts an empty title and a summary', () => {
    expect(newNoteText({ title: '', date: '2026-12-08', summary: 'One.' })).toBe('---\ntitle: ""\ndate: 2026-12-08\nsummary: One.\n---\n\n');
  });
});
