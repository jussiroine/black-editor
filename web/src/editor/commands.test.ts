import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState, type StateCommand, type Transaction } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  blockInsertion,
  COMMANDS,
  enterCommand,
  fileLinkMarkdown,
  imageMarkdown,
  insertImageCommand,
  renumberChanges,
  renumberOnLineEdits,
  shiftListItems,
  toggleTaskAt,
} from './commands';

/* Documents use `|` for a cursor and `«…»` for a selection (anchor at «, head at »). */
function make(src: string, extra: unknown[] = []): EditorState {
  const ranges: { anchor: number; head: number }[] = [];
  let doc = '';
  let anchor = -1;
  for (const ch of src) {
    if (ch === '|') ranges.push({ anchor: doc.length, head: doc.length });
    else if (ch === '«') anchor = doc.length;
    else if (ch === '»') ranges.push({ anchor, head: doc.length });
    else doc += ch;
  }
  return EditorState.create({
    doc,
    selection: EditorSelection.create(ranges.length ? ranges.map((r) => EditorSelection.range(r.anchor, r.head)) : [EditorSelection.cursor(0)]),
    extensions: [markdown({ base: markdownLanguage }), EditorState.allowMultipleSelections.of(true), ...(extra as never[])],
  });
}

function show(state: EditorState): string {
  let doc = state.doc.toString();
  const ranges = [...state.selection.ranges].sort((a, b) => b.from - a.from);
  for (const r of ranges) {
    if (r.empty) doc = doc.slice(0, r.from) + '|' + doc.slice(r.from);
    else doc = doc.slice(0, r.from) + '«' + doc.slice(r.from, r.to) + '»' + doc.slice(r.to);
  }
  return doc;
}

function run(src: string, cmd: StateCommand): string {
  let state = make(src);
  cmd({ state, dispatch: (tr: Transaction) => (state = tr.state) });
  return show(state);
}

describe('inline marks', () => {
  it('wraps a selection in bold and selects the text', () => {
    expect(run('a «word» here', COMMANDS.bold)).toBe('a **«word»** here');
  });
  it('unwraps when the cursor is inside bold', () => {
    expect(run('a **wo|rd** here', COMMANDS.bold)).toBe('a wo|rd here');
  });
  it('unwraps when the selection is exactly the bold text', () => {
    expect(run('a **«word»** here', COMMANDS.bold)).toBe('a «word» here');
  });
  it('inserts a pair at an empty cursor', () => {
    expect(run('a | b', COMMANDS.bold)).toBe('a **|** b');
    expect(run('a | b', COMMANDS.italic)).toBe('a *|* b');
  });
  it('leaves trailing whitespace outside the marks', () => {
    expect(run('«word »next', COMMANDS.italic)).toBe('*«word»* next');
  });
  it('italic does not unwrap bold', () => {
    expect(run('**«word»**', COMMANDS.italic)).toBe('***«word»***');
  });
  it('strike and code', () => {
    expect(run('«gone»', COMMANDS.strike)).toBe('~~«gone»~~');
    expect(run('run «npm i»', COMMANDS.code)).toBe('run `«npm i»`');
    expect(run('run `np|m`', COMMANDS.code)).toBe('run np|m');
  });
  it('works on every selection range', () => {
    expect(run('«a» and «b»', COMMANDS.bold)).toBe('**«a»** and **«b»**');
  });
});

describe('link', () => {
  it('wraps the selection and puts the cursor in the URL', () => {
    expect(run('see «the docs» now', COMMANDS.link)).toBe('see [the docs](|) now');
  });
  it('a selected URL becomes the target', () => {
    expect(run('«https://jussiroine.com»', COMMANDS.link)).toBe('[|](https://jussiroine.com)');
  });
  it('an empty cursor gets a skeleton', () => {
    expect(run('x |', COMMANDS.link)).toBe('x [|]()');
  });
});

describe('line prefixes', () => {
  it('h2 toggles and switches levels', () => {
    expect(run('Tit|le', COMMANDS.h2)).toBe('## Tit|le');
    expect(run('## Tit|le', COMMANDS.h2)).toBe('Tit|le');
    expect(run('### Tit|le', COMMANDS.h2)).toBe('## Tit|le');
    expect(run('## Tit|le', COMMANDS.h3)).toBe('### Tit|le');
  });
  it('quote toggles on every selected line', () => {
    expect(run('«one\ntwo»', COMMANDS.quote)).toBe('> «one\n> two»');
    expect(run('> «one\n> two»', COMMANDS.quote)).toBe('«one\ntwo»');
  });
  it('bullet list toggles and converts', () => {
    expect(run('«a\nb»', COMMANDS.bulletList)).toBe('- «a\n- b»');
    expect(run('- «a\n- b»', COMMANDS.bulletList)).toBe('«a\nb»');
    expect(run('1. «a\n2. b»', COMMANDS.bulletList)).toBe('- «a\n- b»');
  });
  it('ordered list numbers the lines', () => {
    expect(run('«a\nb\nc»', COMMANDS.orderedList)).toBe('1. «a\n2. b\n3. c»');
    expect(run('1. «a\n2. b»', COMMANDS.orderedList)).toBe('«a\nb»');
  });
  it('task list adds and removes boxes', () => {
    expect(run('«a\n- b»', COMMANDS.taskList)).toBe('- [ ] «a\n- [ ] b»');
    expect(run('- [ ] «a\n- [x] b»', COMMANDS.taskList)).toBe('«a\nb»');
  });
  it('an empty line becomes a list item with the cursor after the marker', () => {
    expect(run('|', COMMANDS.bulletList)).toBe('- |');
  });
});

describe('blocks', () => {
  it('code block on an empty line puts the cursor on the opening fence', () => {
    expect(run('para\n\n|', COMMANDS.codeBlock)).toBe('para\n\n```|\n\n```');
  });
  it('code block fences the selected lines', () => {
    expect(run('intro\n«a = 1\nb = 2»\nend', COMMANDS.codeBlock)).toBe('intro\n\n```|\na = 1\nb = 2\n```\n\nend');
  });
  it('a rule after a paragraph gets a blank line (never a setext heading)', () => {
    expect(run('Some text|', COMMANDS.hr)).toBe('Some text\n\n---|');
  });
  it('table inserts a 3×2 skeleton with the first header selected', () => {
    const out = run('|', COMMANDS.table);
    expect(out).toBe('| «Column 1» | Column 2 | Column 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |');
  });
  it('blockInsertion splits a paragraph mid-line', () => {
    const s = make('before after');
    const b = blockInsertion(s, 6, 'X');
    const doc = s.update({ changes: { from: b.from, to: b.to, insert: b.insert } }).state.doc.toString();
    expect(doc).toBe('before\n\nX\n\nafter');
    expect(doc.slice(b.textStart, b.textStart + 1)).toBe('X');
  });
  it('insertImage puts the image on its own line', () => {
    expect(run('Text|\nmore', insertImageCommand('https://x/y.png', 'A [b]'))).toBe('Text\n\n![A \\[b\\]](https://x/y.png)|\n\nmore');
    expect(imageMarkdown('https://x/a b.png')).toBe('![](<https://x/a b.png>)');
    expect(fileLinkMarkdown('https://x/files/a.pdf', 'Slides [v2].pdf')).toBe('[Slides \\[v2\\].pdf](https://x/files/a.pdf)');
    expect(fileLinkMarkdown('https://x/a (1).pdf', 'a')).toBe('[a](<https://x/a (1).pdf>)');
  });
});

describe('lists: indent, outdent, renumber', () => {
  it('Tab nests a bullet under its previous sibling, with its children', () => {
    expect(run('- a\n- b|\n  - c\n- d', shiftListItems(1))).toBe('- a\n  - b|\n    - c\n- d');
  });
  it('Tab on the first item does nothing', () => {
    expect(run('- a|\n- b', shiftListItems(1))).toBe('- a|\n- b');
  });
  it('Shift+Tab moves an item back to its parent level', () => {
    expect(run('- a\n  - b|\n- c', shiftListItems(-1))).toBe('- a\n- b|\n- c');
  });
  it('Tab on an ordered item starts a nested list at 1 and renumbers the rest', () => {
    expect(run('1. a\n2. b|\n3. c', shiftListItems(1))).toBe('1. a\n   1. b|\n2. c');
  });
  it('Shift+Tab renumbers into the parent list', () => {
    expect(run('1. a\n   1. b|\n2. c', shiftListItems(-1))).toBe('1. a\n2. b|\n3. c');
  });
  it('renumberChanges keeps the first number', () => {
    const s = make('3. a\n7. b\n1. c');
    const doc = s.update({ changes: renumberChanges(s, 0, s.doc.length) }).state.doc.toString();
    expect(doc).toBe('3. a\n4. b\n5. c');
  });
  it('deleting a line renumbers the list that contained it', () => {
    const s = make('1. a\n2. b\n3. c\n4. d', [renumberOnLineEdits]);
    const from = s.doc.line(2).from;
    const to = s.doc.line(3).from;
    const doc = s.update({ changes: { from, to }, userEvent: 'delete.line' }).state.doc.toString();
    expect(doc).toBe('1. a\n2. c\n3. d');
  });
  it('typing digits does not fight the user', () => {
    const s = make('1. a\n2. b', [renumberOnLineEdits]);
    const at = s.doc.line(2).from;
    const doc = s.update({ changes: { from: at, to: at + 1, insert: '7' }, userEvent: 'input.type' }).state.doc.toString();
    expect(doc).toBe('1. a\n7. b');
  });
});

describe('Enter', () => {
  it('continues a list', () => {
    expect(run('- one|', enterCommand)).toBe('- one\n- |');
    expect(run('1. one|', enterCommand)).toBe('1. one\n2. |');
    expect(run('- [x] one|', enterCommand)).toBe('- [x] one\n- [ ] |');
  });
  it('an empty item ends the list with a blank line', () => {
    expect(run('- one\n- |', enterCommand)).toBe('- one\n\n|');
  });
  it('a dash under a paragraph (a setext underline) is left to the default newline', () => {
    expect(run('para\n-|', enterCommand)).toBe('para\n-|');
  });
});

describe('tasks', () => {
  it('toggles the box at a position', () => {
    const s = make('- [ ] a');
    const spec = toggleTaskAt(s, 2)!;
    expect(s.update(spec).state.doc.toString()).toBe('- [x] a');
    const s2 = make('- [X] a');
    expect(s2.update(toggleTaskAt(s2, 2)!).state.doc.toString()).toBe('- [ ] a');
    expect(toggleTaskAt(s, 0)).toBeNull();
  });
});
