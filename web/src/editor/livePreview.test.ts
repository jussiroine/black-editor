import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import type { DecorationSet } from '@codemirror/view';
import { buildBlockDecorations, buildLiveDecorations, collectBlocks, linkAt, touches } from './livePreview';
import { ImageWidget, ListPrefixWidget, parseTable, splitRow, TableWidget } from './widgets';

function state(doc: string, cursor: number | [number, number]) {
  const sel = typeof cursor === 'number' ? EditorSelection.cursor(cursor) : EditorSelection.range(cursor[0], cursor[1]);
  return EditorState.create({ doc, selection: sel, extensions: [markdown({ base: markdownLanguage })] });
}

/** The text hidden or replaced by point decorations, and the line classes. */
function inspect(doc: string, cursor: number | [number, number]) {
  const s = state(doc, cursor);
  const tree = ensureSyntaxTree(s, s.doc.length, 1000)!;
  const set = buildLiveDecorations(s, [{ from: 0, to: s.doc.length }], tree);
  return summarise(s, set);
}

function summarise(s: EditorState, set: DecorationSet) {
  const hidden: string[] = [];
  const widgets: string[] = [];
  const lines: string[] = [];
  const marks: string[] = [];
  set.between(0, s.doc.length, (from, to, d) => {
    const spec = d.spec as { widget?: unknown; class?: string };
    if (spec.widget) widgets.push(`${spec.widget.constructor.name}:${s.sliceDoc(from, to)}`);
    else if (from === to) lines.push(spec.class ?? '');
    else if (d.point) hidden.push(s.sliceDoc(from, to));
    else marks.push(`${spec.class}:${s.sliceDoc(from, to)}`);
  });
  return { hidden, widgets, lines, marks };
}

describe('touches', () => {
  it('includes both edges', () => {
    const sel = EditorSelection.single(5);
    expect(touches(sel, 5, 9)).toBe(true);
    expect(touches(sel, 1, 5)).toBe(true);
    expect(touches(sel, 6, 9)).toBe(false);
  });
});

describe('reveal on cursor: inline', () => {
  const doc = 'Say **bold** now';
  it('hides the markers when the cursor is elsewhere', () => {
    expect(inspect(doc, 0).hidden).toEqual(['**', '**']);
  });
  it('reveals them when the cursor touches the node (edges included)', () => {
    expect(inspect(doc, 4).hidden).toEqual([]);
    expect(inspect(doc, 8).hidden).toEqual([]);
    expect(inspect(doc, 12).hidden).toEqual([]);
    expect(inspect(doc, 13).hidden).toEqual(['**', '**']);
  });
  it('a selection overlapping the node reveals it', () => {
    expect(inspect(doc, [0, 6]).hidden).toEqual([]);
  });
  it('emphasis, strike and inline code', () => {
    const r = inspect('x *i* ~~s~~ `c` y', 0);
    expect(r.hidden).toEqual(['*', '*', '~~', '~~', '`', '`']);
    expect(r.marks).toContain('cm-md-inline-code:`c`');
  });
  it('links show only their text until the cursor is inside', () => {
    const doc = 'See [the docs](https://x.y "T") now';
    const off = inspect(doc, 0);
    expect(off.hidden).toEqual(['[', '](https://x.y "T")']);
    expect(off.marks).toContain('cm-md-link:the docs');
    expect(inspect(doc, 8).hidden).toEqual([]);
  });
  it('plain [brackets] are not links', () => {
    expect(inspect('a [sic] b', 0).hidden).toEqual([]);
  });
  it('escapes hide their backslash', () => {
    expect(inspect('a \\*b\\* c', 0).hidden).toEqual(['\\', '\\']);
  });
});

describe('reveal on cursor: blocks', () => {
  it('heading marks are hidden off the line, shown on it', () => {
    const doc = '## Title\n\npara';
    const off = inspect(doc, doc.length);
    expect(off.hidden).toEqual(['## ']);
    expect(off.lines).toContain('cm-md-h cm-md-h2');
    expect(inspect(doc, 5).hidden).toEqual([]);
  });
  it('blockquote marks are hidden per line', () => {
    const doc = '> one\n> two\n\nx';
    expect(inspect(doc, doc.length).hidden).toEqual(['> ', '> ']);
    expect(inspect(doc, 8).hidden).toEqual(['> ']);
  });
  it('a rule becomes a widget off its line', () => {
    const doc = 'a\n\n---\n\nb';
    expect(inspect(doc, 0).widgets).toEqual(['RuleWidget:---']);
    expect(inspect(doc, 4).widgets).toEqual([]);
  });
  it('code fences hide their backticks unless the cursor is in the block', () => {
    const doc = 'x\n\n```js\nlet a = 1;\n```\n';
    const off = inspect(doc, 0);
    expect(off.hidden).toEqual(['```', '```']);
    expect(off.marks).toContain('cm-md-code-info:js');
    expect(off.lines.filter((c) => c.includes('cm-md-code')).length).toBe(3);
    expect(inspect(doc, 12).hidden).toEqual([]);
  });
  it('a markdown-looking line inside a fence is not decorated', () => {
    const doc = '```\n**not bold**\n```';
    expect(inspect(doc, 0).hidden).toEqual([]);
  });
});

describe('lists', () => {
  it('bullets and tasks become prefix widgets', () => {
    const doc = '- one\n- [ ] two\n- [x] three\n\n1. first';
    const r = inspect(doc, doc.length);
    expect(r.widgets).toEqual(['ListPrefixWidget:- ', 'ListPrefixWidget:- [ ] ', 'ListPrefixWidget:- [x] ', 'ListPrefixWidget:1. ']);
  });
  it('a cursor right after the marker keeps the bullet (typing never jumps)', () => {
    const doc = '- one';
    expect(inspect(doc, 2).widgets).toEqual(['ListPrefixWidget:- ']);
  });
  it('a cursor inside the marker reveals it', () => {
    expect(inspect('- one', 1).widgets).toEqual([]);
  });
  it('nested items carry their depth', () => {
    const s = state('- a\n  - b', 0);
    const set = buildLiveDecorations(s, [{ from: 0, to: s.doc.length }], ensureSyntaxTree(s, s.doc.length)!);
    const styles: string[] = [];
    set.between(0, s.doc.length, (_f, _t, d) => {
      const a = (d.spec as { attributes?: { style?: string } }).attributes?.style;
      if (a) styles.push(a);
    });
    expect(styles).toEqual(['--be-depth: 0', '--be-depth: 1']);
  });
  it('the prefix widget compares by label and state', () => {
    expect(new ListPrefixWidget('•', null).eq(new ListPrefixWidget('•', null))).toBe(true);
    expect(new ListPrefixWidget('•', false).eq(new ListPrefixWidget('•', true))).toBe(false);
  });
});

describe('images and tables (block field)', () => {
  const doc = 'Intro\n\n![Alt text](https://x/y.png)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n';
  function blocks(cursor: number) {
    const s = state(doc, cursor);
    ensureSyntaxTree(s, s.doc.length);
    const items = collectBlocks(s);
    expect(items.map((i) => i.kind)).toEqual(['image', 'table']);
    return summarise(s, buildBlockDecorations(s, items));
  }
  it('off the line, the image replaces its source and the table is a widget', () => {
    const r = blocks(0);
    expect(r.widgets).toEqual(['ImageWidget:![Alt text](https://x/y.png)', `TableWidget:${doc.slice(doc.indexOf('| a'), doc.length - 1)}`]);
  });
  it('on the line, the source shows and the image sits below it', () => {
    const r = blocks(doc.indexOf('![') + 3);
    expect(r.widgets[0]).toBe('ImageWidget:');
    expect(r.widgets.length).toBe(2);
  });
  it('a cursor in the table shows its source', () => {
    const r = blocks(doc.indexOf('| 1'));
    expect(r.widgets.map((w) => w.split(':')[0])).toEqual(['ImageWidget']);
  });
  it('image widgets compare by url, alt and placement', () => {
    expect(new ImageWidget('u', 'a', false).eq(new ImageWidget('u', 'a', false))).toBe(true);
    expect(new ImageWidget('u', 'a', false).eq(new ImageWidget('u', 'a', true))).toBe(false);
    expect(new TableWidget('x').eq(new TableWidget('x'))).toBe(true);
  });
});

describe('tables', () => {
  it('splits rows on unescaped pipes outside code', () => {
    expect(splitRow('| a | `x|y` | c \\| d |', 0).map((c) => c.text)).toEqual(['a', '`x|y`', 'c \\| d']);
  });
  it('reads alignment and cell offsets', () => {
    const src = '| L | C | R |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |';
    const t = parseTable(src)!;
    expect(t.align).toEqual(['left', 'center', 'right']);
    expect(t.rows[0]!.map((c) => src.slice(c.offset, c.offset + 1))).toEqual(['1', '2', '3']);
  });
});

describe('links', () => {
  it('finds the URL under a position', () => {
    const doc = 'a [t](https://x.y) b <https://a.b> c https://bare.example';
    const s = state(doc, 0);
    ensureSyntaxTree(s, s.doc.length);
    expect(linkAt(s, 3)).toBe('https://x.y');
    expect(linkAt(s, doc.indexOf('a.b'))).toBe('https://a.b');
    expect(linkAt(s, doc.indexOf('bare'))).toBe('https://bare.example');
    expect(linkAt(s, 0)).toBeNull();
  });
});

describe('mdx', () => {
  it('ESM and JSX blocks are opaque source; markdown after them still renders', async () => {
    const { languageExtension } = await import('./setup');
    const doc = "import Chart from '../Chart.astro'\nexport const x = 1\n\n<Callout type=\"note\">\n**not bold** in JSX\n</Callout>\n\n<div>html</div>\n\nAfter **bold**.";
    const s = EditorState.create({ doc, selection: EditorSelection.cursor(0), extensions: [languageExtension(true)] });
    const tree = ensureSyntaxTree(s, s.doc.length, 1000)!;
    const names: string[] = [];
    tree.iterate({ enter: (n) => void (n.name.startsWith('Mdx') || n.name === 'HTMLBlock' ? names.push(n.name) : undefined) });
    expect(names).toEqual(['MdxEsm', 'MdxJsx', 'HTMLBlock']);
    const r = summarise(s, buildLiveDecorations(s, [{ from: 0, to: s.doc.length }], tree));
    expect(r.hidden).toEqual(['**', '**']);
    expect(r.lines.filter((c) => c === 'cm-md-html').length).toBe(6);
  });
});
