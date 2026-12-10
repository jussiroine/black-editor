import TurndownService from 'turndown';
import { StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { IMAGE_TYPES } from '@shared/api';
import { blockInsertion, escapeAlt, fileLinkMarkdown, imageMarkdown, isUrl } from './commands';

/* Paste, drop and image upload.
   - A URL pasted over a selection becomes [selection](url).
   - Rich HTML becomes markdown through turndown (ATX headings, fenced code, `-` bullets, GFM bits).
   - Ctrl/Cmd+Shift+V pastes plain text.
   - Files (paste, drop, file picker) get a placeholder that is tracked through edits by a
     StateField (mapped ranges, never a string search), then replaced with the uploaded image, or
     with a [name](url) link for any other file (an attachment). */

/* ---------- HTML → markdown ---------- */

let service: TurndownService | null = null;

function cellText(node: Node, td: TurndownService): string {
  const html = (node as HTMLElement).innerHTML ?? '';
  return td
    .turndown(html)
    .replace(/\n+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function turndown(): TurndownService {
  if (service) return service;
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    fence: '```',
    emDelimiter: '_',
    strongDelimiter: '**',
    linkStyle: 'inlined',
  });
  td.remove(['style', 'script', 'meta', 'title', 'head', 'noscript', 'template'] as never);

  // Google Docs wraps the whole clipboard in <b style="font-weight:normal">.
  td.addRule('gdocsWrapper', {
    filter: (node) =>
      (node.nodeName === 'B' || node.nodeName === 'STRONG') && /font-weight:\s*(normal|400)/i.test(node.getAttribute('style') ?? ''),
    replacement: (content) => content,
  });
  // Styled spans (Google Docs, Word): bold / italic by style.
  td.addRule('styledSpan', {
    filter: (node) => node.nodeName === 'SPAN' && /font-(weight:\s*(bold|[6-9]00)|style:\s*italic)/i.test(node.getAttribute('style') ?? ''),
    replacement: (content, node) => {
      if (!content.trim()) return content;
      const style = (node as HTMLElement).getAttribute('style') ?? '';
      let out = content.trim();
      if (/font-style:\s*italic/i.test(style)) out = `_${out}_`;
      if (/font-weight:\s*(bold|[6-9]00)/i.test(style)) out = `**${out}**`;
      const lead = /^\s*/.exec(content)![0];
      const trail = /\s*$/.exec(content)![0];
      return lead + out + trail;
    },
  });
  td.addRule('strike', {
    filter: ['del', 's', 'strike'] as never,
    replacement: (content) => (content.trim() ? `~~${content}~~` : content),
  });
  // Fenced code keeps its language (class="language-x" / "lang-x" on <pre> or <code>).
  td.addRule('fencedLang', {
    filter: (node) => node.nodeName === 'PRE',
    replacement: (_content, node) => {
      const pre = node as HTMLElement;
      const code = pre.querySelector('code') ?? pre;
      const cls = `${code.getAttribute('class') ?? ''} ${pre.getAttribute('class') ?? ''}`;
      const lang = /(?:language|lang)-([\w#+.-]+)/.exec(cls)?.[1] ?? pre.getAttribute('data-language') ?? '';
      const text = (code.textContent ?? '').replace(/\n$/, '');
      let fence = '```';
      while (text.includes(fence)) fence += '`';
      return `\n\n${fence}${lang}\n${text}\n${fence}\n\n`;
    },
  });
  // List items with a single space after the marker (turndown pads to four columns).
  td.addRule('listItem', {
    filter: 'li',
    replacement: (content, node, options) => {
      const parent = node.parentNode as HTMLElement | null;
      let prefix = (options.bulletListMarker ?? '-') + ' ';
      if (parent?.nodeName === 'OL') {
        const start = Number(parent.getAttribute('start') ?? '1') || 1;
        prefix = `${start + Array.prototype.indexOf.call(parent.children, node)}. `;
      }
      const body = content
        .replace(/^\n+/, '')
        .replace(/^(\[[ x]\])[ \t]+/, '$1 ')
        .replace(/\n+$/, '\n')
        .replace(/\n(?=.)/g, '\n' + ' '.repeat(prefix.length));
      return prefix + body + (node.nextSibling && !/\n$/.test(body) ? '\n' : '');
    },
  });
  // Task list items.
  td.addRule('taskCheckbox', {
    filter: (node) => node.nodeName === 'INPUT' && (node as HTMLInputElement).type === 'checkbox',
    replacement: (_c, node) => ((node as HTMLInputElement).checked || (node as HTMLElement).hasAttribute('checked') ? '[x] ' : '[ ] '),
  });
  // GFM tables (a simple grid; merged cells are flattened).
  td.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => {
      const rows = [...(node as HTMLTableElement).querySelectorAll('tr')];
      if (rows.length === 0) return '';
      const grid = rows.map((tr) => [...tr.children].filter((c) => /^T[HD]$/.test(c.nodeName)).map((c) => cellText(c, td)));
      const cols = Math.max(...grid.map((r) => r.length));
      if (cols === 0) return '';
      const line = (r: string[]) => '| ' + Array.from({ length: cols }, (_, i) => r[i] ?? '').join(' | ') + ' |';
      const [head, ...body] = grid;
      return '\n\n' + [line(head!), line(Array(cols).fill('---')), ...body.map(line)].join('\n') + '\n\n';
    },
  });
  // Word's empty paragraphs and namespaced tags.
  td.addRule('officeNoise', {
    filter: (node) => /^O:P$/i.test(node.nodeName),
    replacement: () => '',
  });
  service = td;
  return td;
}

/** HTML that carries structure worth keeping; editors like VS Code put styled divs/spans only. */
export function htmlHasStructure(html: string): boolean {
  return /<(p|h[1-6]|ul|ol|li|a\s|strong|b|em|i|table|img|blockquote|pre|code|del|s|br)\b/i.test(html);
}

export function htmlToMarkdown(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?(html|body)[^>]*>/gi, '')
    .replace(/<!--StartFragment-->|<!--EndFragment-->/g, '');
  return turndown()
    .turndown(cleaned)
    .replace(/ /g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ---------- Upload placeholders ---------- */

interface Placeholder {
  id: number;
  from: number;
  to: number;
}

const addPlaceholders = StateEffect.define<Placeholder[]>();
const removePlaceholder = StateEffect.define<number>();

export const placeholderField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(addPlaceholders)) {
        set = set.update({
          add: e.value
            .filter((p) => p.to > p.from)
            .map((p) => Decoration.mark({ class: 'cm-md-uploading', id: p.id, inclusiveStart: false, inclusiveEnd: false }).range(p.from, p.to)),
          sort: true,
        });
      } else if (e.is(removePlaceholder)) {
        set = set.update({ filter: (_f, _t, d) => d.spec.id !== e.value });
      }
    }
    return set;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Current range of placeholder `id`, or null when it was deleted (or another note was opened). */
export function placeholderRange(state: EditorState, id: number): { from: number; to: number } | null {
  const set = state.field(placeholderField, false);
  if (!set) return null;
  let found: { from: number; to: number } | null = null;
  set.between(0, state.doc.length, (from, to, d) => {
    if (d.spec.id === id) {
      found = { from, to };
      return false;
    }
    return;
  });
  return found;
}

export function altFromFileName(name: string): string {
  return name
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function placeholderText(name: string, image = true): string {
  return `${image ? '!' : ''}[Uploading ${escapeAlt(name)}…]()`;
}

let nextId = 1;

export interface UploadHooks {
  /** Upload an image (isInlineImage) or a file attachment; resolve to its public URL. */
  upload(file: File): Promise<{ url: string }>;
  onError?(file: File, error: unknown): void;
}

/** An image the image pipeline accepts, shown inline as ![alt](url). Any other file becomes a link. */
export function isInlineImage(f: { type: string }): boolean {
  return (IMAGE_TYPES as readonly string[]).includes(f.type);
}

/** Insert a placeholder per file at `pos`, then upload them in order and swap in images and links. */
export async function uploadFiles(view: EditorView, files: File[], pos: number, hooks: UploadHooks): Promise<void> {
  if (files.length === 0) return;
  const texts = files.map((f) => placeholderText(f.name || (isInlineImage(f) ? 'image' : 'file'), isInlineImage(f)));
  const b = blockInsertion(view.state, pos, texts.join('\n\n'));
  const list: Placeholder[] = [];
  let at = b.textStart;
  for (const t of texts) {
    list.push({ id: nextId++, from: at, to: at + t.length });
    at += t.length + 2;
  }
  // Effect positions are in the new document: the field maps its old ranges, then adds these.
  view.dispatch({
    changes: { from: b.from, to: b.to, insert: b.insert },
    selection: { anchor: b.textStart + texts.join('\n\n').length },
    effects: addPlaceholders.of(list),
    scrollIntoView: true,
    userEvent: 'input.paste',
  });

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const ph = list[i]!;
    try {
      const { url } = await hooks.upload(file);
      const r = alive(view) ? placeholderRange(view.state, ph.id) : null;
      if (!r) continue;
      view.dispatch({
        changes: {
          from: r.from,
          to: r.to,
          insert: isInlineImage(file) ? imageMarkdown(url, altFromFileName(file.name || '')) : fileLinkMarkdown(url, file.name || 'file'),
        },
        effects: removePlaceholder.of(ph.id),
        userEvent: 'input.upload',
      });
    } catch (err) {
      if (alive(view)) {
        const r = placeholderRange(view.state, ph.id);
        if (r) view.dispatch({ changes: removalChange(view.state, r), effects: removePlaceholder.of(ph.id), userEvent: 'delete.upload' });
      }
      hooks.onError?.(file, err);
    }
  }
}

function alive(view: EditorView) {
  return view.dom.isConnected;
}

/** Remove a failed placeholder, and the blank line it would leave behind. */
export function removalChange(state: EditorState, r: { from: number; to: number }): { from: number; to: number } {
  const doc = state.doc;
  const line = doc.lineAt(r.from);
  if (line.from !== r.from || line.to !== r.to) return r;
  if (line.number < doc.lines) {
    const next = doc.line(line.number + 1);
    if (next.text.trim() === '') return { from: line.from, to: Math.min(doc.length, next.to + 1) };
    return { from: line.from, to: line.to + 1 };
  }
  if (line.number > 1) {
    const prev = doc.line(line.number - 1);
    if (prev.text.trim() === '' && prev.number > 1) return { from: prev.from - 1, to: line.to };
    return { from: prev.to, to: line.to };
  }
  return r;
}

/* ---------- Paste and drop ---------- */

function inCode(state: EditorState, pos: number): boolean {
  for (let n: { name: string; parent: unknown } | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent as never) {
    if (n.name === 'FencedCode' || n.name === 'CodeBlock' || n.name === 'InlineCode') return true;
  }
  return false;
}

/** What a paste should insert (null: let CodeMirror paste the plain text). Exported for tests. */
export function pasteText(state: EditorState, plain: string, html: string, plainOnly: boolean): string | null {
  const sel = state.selection.main;
  if (plainOnly) return plain;
  if (inCode(state, sel.from)) return null;
  const trimmed = plain.trim();
  if (!sel.empty && isUrl(trimmed) && !state.sliceDoc(sel.from, sel.to).includes('\n')) {
    const text = state.sliceDoc(sel.from, sel.to);
    if (!isUrl(text)) return `[${text}](${trimmed})`;
  }
  if (html && htmlHasStructure(html)) {
    const md = htmlToMarkdown(html);
    if (md) return md;
  }
  return null;
}

export function pasteAndDrop(hooks: () => UploadHooks): Extension {
  let plainUntil = 0;
  return [
    placeholderField,
    EditorView.domEventHandlers({
      keydown(e) {
        // Ctrl/Cmd+Shift+V: the next paste is plain text.
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'V' || e.key === 'v')) plainUntil = Date.now() + 1000;
        return false;
      },
      paste(e, view) {
        const data = e.clipboardData;
        if (!data) return false;
        const files = [...data.files];
        if (files.length > 0) {
          e.preventDefault();
          void uploadFiles(view, files, view.state.selection.main.head, hooks());
          return true;
        }
        const plainOnly = Date.now() < plainUntil;
        plainUntil = 0;
        const text = pasteText(view.state, data.getData('text/plain'), data.getData('text/html'), plainOnly);
        if (text === null) return false;
        e.preventDefault();
        view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input.paste' });
        return true;
      },
      dragover(e) {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
        return false;
      },
      drop(e, view) {
        const files = [...(e.dataTransfer?.files ?? [])];
        if (files.length === 0) return false;
        e.preventDefault();
        const at = view.posAtCoords({ x: e.clientX, y: e.clientY });
        // A drop lands between lines (the end of the line under the pointer), never mid-word.
        const pos = at === null ? view.state.selection.main.head : view.state.doc.lineAt(at).to;
        void uploadFiles(view, files, pos, hooks());
        return true;
      },
    }),
  ];
}
