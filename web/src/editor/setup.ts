import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state';
import { drawSelection, dropCursor, EditorView, keymap, placeholder, rectangularSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { syntaxHighlighting } from '@codemirror/language';
import { deleteMarkupBackward, markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { search, searchKeymap } from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import type { BlockContext, Line, MarkdownConfig } from '@lezer/markdown';
import { COMMANDS, enterCommand, renumberOnLineEdits, shiftTabCommand, tabCommand } from './commands';
import { livePreview } from './livePreview';
import { pasteAndDrop, type UploadHooks } from './paste';
import { editorHighlightStyle } from './theme';
import type { EditorMode } from './MarkdownEditor';

/* ---------- MDX: ESM and JSX blocks stay source ---------- */

const ESM_RE = /^(import|export)\s/;
const JSX_RE = /^(<\/?[A-Za-z][\w.:-]*(\s|\/?>|$)|<>|<\/>|\{)/;

/** In .mdx files, top-level import/export lines and JSX/expression blocks are parsed as opaque
    blocks (MdxEsm, MdxJsx) that run to the next blank line, so no markdown is applied inside. */
export const mdxBlocks: MarkdownConfig = {
  defineNodes: [
    { name: 'MdxEsm', block: true, style: t.meta },
    { name: 'MdxJsx', block: true, style: t.meta },
  ],
  parseBlock: [
    {
      name: 'MdxEsm',
      before: 'HTMLBlock',
      parse(cx, line) {
        if (cx.parentType().name !== 'Document' || line.indent > 0 || !ESM_RE.test(line.text)) return false;
        return consume(cx, line, 'MdxEsm');
      },
    },
    {
      name: 'MdxJsx',
      before: 'HTMLBlock',
      parse(cx, line) {
        if (cx.parentType().name !== 'Document' || line.indent > 3) return false;
        const text = line.text.slice(line.pos);
        // Lowercase HTML stays HTML (the base parser), capitalised tags and {expressions} are JSX.
        if (!JSX_RE.test(text) || /^<\/?[a-z]/.test(text)) return false;
        return consume(cx, line, 'MdxJsx');
      },
    },
  ],
};

/** Consume lines up to the next blank line as one opaque block. `line` is the context's current
    line object, which nextLine() advances in place. */
function consume(cx: BlockContext, line: Line, type: string): boolean {
  const from = cx.lineStart;
  while (cx.nextLine() && line.text.trim() !== '') {
    // keep going
  }
  cx.addElement(cx.elt(type, from, cx.prevLineEnd()));
  return true;
}

/* ---------- Extensions ---------- */

export const modeConf = new Compartment();
export const langConf = new Compartment();

export function languageExtension(mdx: boolean): Extension {
  return markdown({
    base: markdownLanguage,
    codeLanguages: languages,
    extensions: mdx ? [mdxBlocks] : [],
    completeHTMLTags: false,
    pasteURLAsLink: false,
    addKeymap: false, // bound below, so Enter on an empty item always ends the list
  });
}

export function modeExtension(mode: EditorMode): Extension {
  return [
    EditorView.editorAttributes.of({ class: mode === 'live' ? 'cm-mode-live' : 'cm-mode-source' }),
    mode === 'live' ? livePreview() : [],
  ];
}

export interface EditorCallbacks extends UploadHooks {
  onChange(text: string): void;
  toggleMode(): void;
}

const run = (name: keyof typeof COMMANDS) => (view: EditorView) => COMMANDS[name](view);

export function editorExtensions(opts: { mode: EditorMode; mdx: boolean; callbacks: EditorCallbacks }): Extension {
  const cb = opts.callbacks;
  return [
    history(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    EditorState.allowMultipleSelections.of(true),
    EditorView.lineWrapping,
    placeholder('Start writing…'),
    langConf.of(languageExtension(opts.mdx)),
    syntaxHighlighting(editorHighlightStyle),
    search({ top: false }),
    renumberOnLineEdits,
    Prec.high(
      keymap.of([
        { key: 'Mod-b', run: run('bold') },
        { key: 'Mod-i', run: run('italic') },
        { key: 'Mod-k', run: run('link') },
        { key: 'Mod-Shift-x', run: run('strike') },
        { key: 'Mod-`', run: run('code') },
        {
          key: 'Mod-e',
          run: () => {
            cb.toggleMode();
            return true;
          },
        },
        { key: 'Tab', run: tabCommand, shift: shiftTabCommand },
        { key: 'Enter', run: enterCommand },
        { key: 'Backspace', run: deleteMarkupBackward },
      ]),
    ),
    keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
    EditorView.contentAttributes.of({
      spellcheck: 'true',
      lang: 'en-GB',
      autocorrect: 'on',
      autocapitalize: 'sentences',
      'aria-label': 'Note text',
      'aria-multiline': 'true',
    }),
    EditorView.scrollMargins.of(() => ({ top: 72, bottom: 48 })),
    pasteAndDrop(() => cb),
    modeConf.of(modeExtension(opts.mode)),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) cb.onChange(u.state.doc.toString());
    }),
  ];
}

export function createEditorState(doc: string, opts: { mode: EditorMode; mdx: boolean; callbacks: EditorCallbacks }): EditorState {
  return EditorState.create({ doc, extensions: editorExtensions(opts) });
}
