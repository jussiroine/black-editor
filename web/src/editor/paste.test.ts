// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorView } from '@codemirror/view';
import {
  altFromFileName,
  htmlHasStructure,
  htmlToMarkdown,
  pasteText,
  placeholderField,
  placeholderText,
  removalChange,
  uploadFiles,
} from './paste';

function state(doc: string, from: number, to = from) {
  const s = EditorState.create({ doc, selection: EditorSelection.range(from, to), extensions: [markdown({ base: markdownLanguage }), placeholderField] });
  ensureSyntaxTree(s, s.doc.length);
  return s;
}

describe('htmlToMarkdown', () => {
  it('headings, emphasis, links and lists', () => {
    const md = htmlToMarkdown(
      '<h2>Title</h2><p>Some <strong>bold</strong>, <em>italic</em> and <a href="https://x.y">a link</a>.</p><ul><li>one</li><li>two</li></ul><ol><li>first</li></ol>',
    );
    expect(md).toBe('## Title\n\nSome **bold**, _italic_ and [a link](https://x.y).\n\n- one\n- two\n\n1. first');
  });
  it('fenced code keeps its language', () => {
    const md = htmlToMarkdown('<pre><code class="language-powershell">Get-AzContext\n</code></pre>');
    expect(md).toBe('```powershell\nGet-AzContext\n```');
  });
  it('strikethrough, tables and task boxes (GFM)', () => {
    expect(htmlToMarkdown('<p><del>old</del> new</p>')).toBe('~~old~~ new');
    expect(htmlToMarkdown('<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>x | y</td></tr></table>')).toBe(
      '| A | B |\n| --- | --- |\n| 1 | x \\| y |',
    );
    expect(htmlToMarkdown('<ul><li><input type="checkbox" checked> done</li><li><input type="checkbox">todo</li></ul>')).toBe('- [x] done\n- [ ] todo');
  });
  it('Google Docs: the bold wrapper is ignored, styled spans count', () => {
    const md = htmlToMarkdown(
      '<b style="font-weight:normal;" id="docs-internal-guid-1"><p><span style="font-weight:700">Key</span> point</p></b>',
    );
    expect(md).toBe('**Key** point');
  });
  it('drops scripts, styles and comments', () => {
    expect(htmlToMarkdown('<style>p{}</style><!--x--><p>Hi</p><script>alert(1)</script>')).toBe('Hi');
  });
  it('recognises HTML that is only styling (VS Code) as not worth converting', () => {
    expect(htmlHasStructure('<div style="color: #fff"><span style="color:red">const</span> x</div>')).toBe(false);
    expect(htmlHasStructure('<p>Hi</p>')).toBe(true);
  });
});

describe('pasteText', () => {
  it('a URL over a selection becomes a link', () => {
    expect(pasteText(state('see the docs', 4, 12), 'https://x.y/z', '', false)).toBe('[the docs](https://x.y/z)');
  });
  it('a URL without a selection is pasted as is', () => {
    expect(pasteText(state('see ', 4), 'https://x.y', '', false)).toBeNull();
  });
  it('rich HTML becomes markdown', () => {
    expect(pasteText(state('', 0), 'Bold', '<p><b>Bold</b></p>', false)).toBe('**Bold**');
  });
  it('plain-text paste ignores the HTML', () => {
    expect(pasteText(state('', 0), 'Bold', '<p><b>Bold</b></p>', true)).toBe('Bold');
  });
  it('inside a code fence the plain text wins', () => {
    const doc = '```\nx\n```';
    expect(pasteText(state(doc, 5), 'Bold', '<p><b>Bold</b></p>', false)).toBeNull();
  });
});

describe('uploads', () => {
  it('alt text from the file name', () => {
    expect(altFromFileName('azure-portal_overview.final.png')).toBe('azure portal overview.final');
    expect(altFromFileName('Screenshot 2026-12-08.jpeg')).toBe('Screenshot 2026 12 08');
    expect(placeholderText('a[1].png')).toBe('![Uploading a\\[1\\].png…]()');
    expect(placeholderText('slides.pdf', false)).toBe('[Uploading slides.pdf…]()');
  });

  it('removing a failed placeholder takes its blank line with it', () => {
    const doc = 'a\n\n![Uploading x…]()\n\nb';
    const s = state(doc, 0);
    const from = doc.indexOf('!');
    const r = removalChange(s, { from, to: doc.indexOf(')') + 1 });
    expect(s.update({ changes: r }).state.doc.toString()).toBe('a\n\nb');
  });

  it('placeholders are tracked through edits and replaced in order', async () => {
    const parent = document.createElement('div');
    document.body.append(parent);
    const view = new EditorView({ state: state('Intro', 5), parent });
    const resolvers: ((v: { url: string }) => void)[] = [];
    const errors: string[] = [];
    const files = [new File(['a'], 'first-shot.png', { type: 'image/png' }), new File(['b'], 'fail.png', { type: 'image/png' }), new File(['c'], 'notes.txt', { type: 'text/plain' })];
    const done = uploadFiles(view, files, 5, {
      upload: (f) =>
        f.name === 'fail.png'
          ? Promise.reject(new Error('nope'))
          : f.name === 'notes.txt'
            ? Promise.resolve({ url: 'https://img/files/notes.txt' })
            : new Promise((r) => {
                resolvers.push(r);
              }),
      onError: (f) => errors.push(f.name),
    });
    // Images get an image placeholder; any other file a link placeholder.
    expect(view.state.doc.toString()).toBe('Intro\n\n![Uploading first-shot.png…]()\n\n![Uploading fail.png…]()\n\n[Uploading notes.txt…]()');
    // The user types above the placeholder while the upload runs.
    view.dispatch({ changes: { from: 0, insert: 'New first line\n' } });
    resolvers[0]!({ url: 'https://img/x.png' });
    await done;
    expect(view.state.doc.toString()).toBe('New first line\nIntro\n\n![first shot](https://img/x.png)\n\n[notes.txt](https://img/files/notes.txt)');
    expect(errors).toEqual(['fail.png']);
    view.destroy();
  });
});
