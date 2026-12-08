import { EditorSelection, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode, SyntaxNodeRef, Tree } from '@lezer/common';
import { ImageWidget, ListPrefixWidget, RuleWidget, TableWidget } from './widgets';

/*
 * Obsidian-style live preview. The document stays plain markdown; decorations hide the markup and
 * style what it means, except where the selection is:
 *   - inline marks (emphasis, code, links) are revealed while a selection range touches the node;
 *   - block marks (#, >, ---, fences, images, tables) while it touches the node's line(s);
 *   - list prefixes only while the cursor is inside the prefix itself, so typing an item never jumps.
 * Inline decorations are computed for the visible ranges only (ViewPlugin). Images and tables need
 * block widgets, which a plugin may not provide, so they come from a StateField that keeps a list of
 * those nodes (rebuilt when the document or tree changes) and re-decorates on selection changes.
 */

type Sel = EditorSelection;

/** Does any selection range touch [from, to] (edges included)? */
export function touches(sel: Sel, from: number, to: number): boolean {
  for (const r of sel.ranges) if (r.from <= to && r.to >= from) return true;
  return false;
}

/** Does any selection range touch the lines spanned by [from, to]? */
export function touchesLines(state: EditorState, sel: Sel, from: number, to: number): boolean {
  return touches(sel, state.doc.lineAt(from).from, state.doc.lineAt(to).to);
}

/** Is a cursor strictly inside [from, to), or a non-empty selection overlapping it? */
function inside(sel: Sel, from: number, to: number): boolean {
  for (const r of sel.ranges) {
    if (r.empty ? r.head > from && r.head < to : r.from < to && r.to > from) return true;
  }
  return false;
}

const hide = Decoration.replace({});
const lineDeco = (cls: string, attrs?: Record<string, string>) =>
  Decoration.line({ class: cls, attributes: attrs });
const markDeco = (cls: string, attrs?: Record<string, string>) => Decoration.mark({ class: cls, attributes: attrs });

const HEADING = /^(?:ATX|Setext)Heading(\d)$/;
const BLOCK_SOURCE = new Set(['HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock', 'MdxEsm', 'MdxJsx']);

function childrenNamed(node: SyntaxNode, name: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let c = node.firstChild; c; c = c.nextSibling) if (c.name === name) out.push(c);
  return out;
}

function listDepth(node: SyntaxNode): number {
  let d = 0;
  for (let p = node.parent; p; p = p.parent) if (p.name === 'ListItem') d++;
  return d;
}

function within(node: SyntaxNode, names: string[]): boolean {
  for (let p = node.parent; p; p = p.parent) if (names.includes(p.name)) return true;
  return false;
}

/** The URL of a Link/Image/Autolink node, if it has one. */
export function nodeUrl(state: EditorState, node: SyntaxNode): string | null {
  if (node.name === 'URL') return state.sliceDoc(node.from, node.to);
  const url = node.getChild('URL');
  if (url) return state.sliceDoc(url.from, url.to).replace(/^<|>$/g, '');
  return null;
}

/* ---------- Inline and line decorations (visible ranges) ---------- */

export function buildLiveDecorations(
  state: EditorState,
  ranges: readonly { from: number; to: number }[],
  tree: Tree = syntaxTree(state),
): DecorationSet {
  const sel = state.selection;
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  const seen = new Set<string>();
  const add = (key: string, r: Range<Decoration>) => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };
  const hideRange = (from: number, to: number) => {
    if (to > from) add(`h${from}:${to}`, hide.range(from, to));
  };
  const lineClass = (pos: number, cls: string, attrs?: Record<string, string>) =>
    add(`l${pos}:${cls}`, lineDeco(cls, attrs).range(pos));
  /** Line decorations for every line of [from, to] inside the visible range [vf, vt]. */
  const eachLine = (from: number, to: number, vf: number, vt: number, fn: (lineFrom: number, i: number, n: number) => void) => {
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(to).number;
    const lo = Math.max(first, doc.lineAt(vf).number);
    const hi = Math.min(last, doc.lineAt(vt).number);
    for (let n = lo; n <= hi; n++) fn(doc.line(n).from, n - first, last - first);
  };
  // Lines that start a list item, and continuation lines inside items (with their depth).
  const itemLines = new Set<number>();
  const contLines = new Map<number, number>();
  const codeLines = new Set<number>();

  for (const { from: vf, to: vt } of ranges) {
    tree.iterate({
      from: vf,
      to: vt,
      enter: (ref: SyntaxNodeRef) => {
        const name = ref.name;
        const { from, to } = ref;

        const h = HEADING.exec(name);
        if (h) {
          const level = Math.min(Number(h[1]), 4);
          const node = ref.node;
          const setext = name.startsWith('Setext');
          const contentEnd = setext ? (node.getChild('HeaderMark')?.from ?? to) : to;
          eachLine(from, Math.max(from, contentEnd - 1), vf, vt, (lf) => lineClass(lf, `cm-md-h cm-md-h${level}`));
          if (setext) {
            const mark = node.getChild('HeaderMark');
            if (mark) lineClass(doc.lineAt(mark.from).from, 'cm-md-setext-mark');
            return false;
          }
          if (!touchesLines(state, sel, from, to)) {
            for (const mark of childrenNamed(node, 'HeaderMark')) {
              const line = doc.lineAt(mark.from);
              if (mark.from === line.from || /^\s*$/.test(doc.sliceString(line.from, mark.from))) {
                // Opening marks and the space after them.
                let end = mark.to;
                while (end < line.to && /[ \t]/.test(doc.sliceString(end, end + 1))) end++;
                hideRange(line.from, end);
              } else {
                // Closing sequence (## Title ##) and the space before it.
                let start = mark.from;
                while (start > line.from && /[ \t]/.test(doc.sliceString(start - 1, start))) start--;
                hideRange(start, mark.to);
              }
            }
          }
          return;
        }

        switch (name) {
          case 'Emphasis':
          case 'StrongEmphasis':
          case 'Strikethrough': {
            if (!touches(sel, from, to)) {
              const mark = name === 'Strikethrough' ? 'StrikethroughMark' : 'EmphasisMark';
              for (const m of childrenNamed(ref.node, mark)) hideRange(m.from, m.to);
            }
            return;
          }
          case 'InlineCode': {
            add(`c${from}`, markDeco('cm-md-inline-code').range(from, to));
            if (!touches(sel, from, to)) {
              for (const m of childrenNamed(ref.node, 'CodeMark')) hideRange(m.from, m.to);
            }
            return false;
          }
          case 'Link': {
            const node = ref.node;
            const marks = childrenNamed(node, 'LinkMark');
            const url = nodeUrl(state, node);
            const label = node.getChild('LinkLabel');
            const first = marks[0];
            const second = marks[1];
            // A bare [text] with neither URL nor reference is just brackets in prose.
            if (!first || !second || (marks.length < 3 && !label)) return;
            const textFrom = first.to;
            const textTo = second.from;
            const attrs: Record<string, string> = url ? { title: url, 'data-href': url } : {};
            if (textTo > textFrom) add(`a${textFrom}`, markDeco('cm-md-link', attrs).range(textFrom, textTo));
            if (!touches(sel, from, to)) {
              hideRange(first.from, first.to);
              hideRange(second.from, to);
            }
            return;
          }
          case 'Image':
            // Drawn by the image field (block widgets).
            return false;
          case 'Autolink': {
            const url = ref.node.getChild('URL');
            if (url) add(`a${url.from}`, markDeco('cm-md-link', { title: state.sliceDoc(url.from, url.to) }).range(url.from, url.to));
            if (!touches(sel, from, to)) for (const m of childrenNamed(ref.node, 'LinkMark')) hideRange(m.from, m.to);
            return false;
          }
          case 'URL': {
            // A bare URL (GFM autolink literal).
            const parent = ref.node.parent?.name;
            if (parent !== 'Link' && parent !== 'Image' && parent !== 'Autolink' && parent !== 'LinkReference') {
              const u = state.sliceDoc(from, to);
              add(`a${from}`, markDeco('cm-md-link cm-md-bare-url', { title: u, 'data-href': u }).range(from, to));
            }
            return;
          }
          case 'Escape':
            if (!touches(sel, from, to)) hideRange(from, from + 1);
            return;
          case 'HTMLTag':
          case 'Comment':
            add(`x${from}`, markDeco('cm-md-html-inline').range(from, to));
            return false;
          case 'Blockquote': {
            eachLine(from, to, vf, vt, (lf) => lineClass(lf, 'cm-md-quote'));
            return;
          }
          case 'QuoteMark': {
            if (!touchesLines(state, sel, from, to)) {
              const line = doc.lineAt(from);
              let end = to;
              if (doc.sliceString(end, end + 1) === ' ') end++;
              // Only hide when the quote mark is the start of the line's visible text.
              if (/^[\s>]*$/.test(doc.sliceString(line.from, from))) hideRange(from, end);
            }
            return;
          }
          case 'HorizontalRule': {
            const line = doc.lineAt(from);
            lineClass(line.from, 'cm-md-hr-line');
            if (!touchesLines(state, sel, from, to)) {
              add(`r${from}`, Decoration.replace({ widget: new RuleWidget() }).range(from, to));
            }
            return false;
          }
          case 'FencedCode':
          case 'CodeBlock': {
            const node = ref.node;
            const revealed = touchesLines(state, sel, from, to);
            const fenced = name === 'FencedCode';
            const marks = fenced ? childrenNamed(node, 'CodeMark') : [];
            const closed = marks.length >= 2;
            eachLine(from, to, vf, vt, (lf, i, n) => {
              codeLines.add(lf);
              let cls = 'cm-md-code';
              if (i === 0) cls += ' cm-md-code-first';
              if (i === n) cls += ' cm-md-code-last';
              if (fenced && (i === 0 || (i === n && closed))) cls += ' cm-md-fence' + (revealed ? '' : ' cm-md-fence-hidden');
              lineClass(lf, cls);
            });
            if (fenced && !revealed) {
              for (const m of marks) hideRange(m.from, m.to);
              const info = node.getChild('CodeInfo');
              if (info) add(`i${info.from}`, markDeco('cm-md-code-info').range(info.from, info.to));
            }
            return false;
          }
          case 'Table': {
            if (touchesLines(state, sel, from, to)) eachLine(from, to, vf, vt, (lf) => lineClass(lf, 'cm-md-table-src'));
            return false;
          }
          case 'LinkReference': {
            eachLine(from, to, vf, vt, (lf) => lineClass(lf, 'cm-md-linkref'));
            return false;
          }
          case 'ListItem': {
            const node = ref.node;
            const mark = node.getChild('ListMark');
            if (!mark) return;
            const line = doc.lineAt(mark.from);
            itemLines.add(line.from);
            const depth = listDepth(node);
            // Continuation lines of this item (its own paragraphs; nested items handle themselves).
            const lastLine = doc.lineAt(Math.max(from, to - 1)).number;
            for (let n = line.number + 1; n <= lastLine; n++) {
              const l = doc.line(n);
              if (l.from > vt) break;
              if (l.to < vf) continue;
              contLines.set(l.from, Math.max(contLines.get(l.from) ?? -1, depth + 1));
            }
            // Prefix: indentation, marker, spacing, task box.
            const indent = doc.sliceString(line.from, mark.from);
            const plainIndent = /^[ \t]*$/.test(indent);
            let end = mark.to;
            while (end < line.to && /[ \t]/.test(doc.sliceString(end, end + 1))) end++;
            const task = node.getChild('Task')?.getChild('TaskMarker');
            let checked: boolean | null = null;
            if (task && task.from === end) {
              checked = /x/i.test(doc.sliceString(task.from, task.to));
              end = task.to;
              while (end < line.to && /[ \t]/.test(doc.sliceString(end, end + 1))) end++;
            }
            const markText = doc.sliceString(mark.from, mark.to);
            const ordered = /^\d/.test(markText);
            const hideFrom = plainIndent ? line.from : mark.from;
            if (inside(sel, hideFrom, end)) {
              lineClass(line.from, 'cm-md-li-src');
              return;
            }
            const label = ordered ? markText : '•';
            add(`p${hideFrom}`, Decoration.replace({ widget: new ListPrefixWidget(label, checked) }).range(hideFrom, end));
            if (plainIndent) {
              lineClass(line.from, 'cm-md-li' + (ordered ? ' cm-md-li-ol' : '') + (checked !== null ? ' cm-md-li-task' : '') + (checked ? ' cm-md-li-done' : ''), {
                style: `--be-depth: ${depth}`,
              });
            }
            return;
          }
        }
        if (BLOCK_SOURCE.has(name)) {
          eachLine(from, to, vf, vt, (lf) => lineClass(lf, 'cm-md-html'));
          return false;
        }
        return;
      },
    });
  }

  // Continuation lines inside list items: indent to the item's text, hide the raw indentation.
  for (const [lf, depth] of contLines) {
    if (itemLines.has(lf) || codeLines.has(lf)) continue;
    const line = doc.lineAt(lf);
    if (line.text.trim() === '') continue;
    const ws = /^[ \t]*/.exec(line.text)![0].length;
    if (ws > 0 && inside(sel, line.from, line.from + ws + 1)) continue;
    hideRange(line.from, line.from + ws);
    lineClass(line.from, 'cm-md-li-cont', { style: `--be-depth: ${depth}` });
  }

  return Decoration.set(out, true);
}

const livePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildLiveDecorations(view.state, view.visibleRanges);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.selectionSet || syntaxTree(u.state) !== syntaxTree(u.startState)) {
        this.decorations = buildLiveDecorations(u.state, u.view.visibleRanges);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

/* ---------- Images and tables (block widgets) ---------- */

export interface BlockItem {
  kind: 'image' | 'table';
  from: number;
  to: number;
  url: string;
  alt: string;
}

export function collectBlocks(state: EditorState): BlockItem[] {
  const items: BlockItem[] = [];
  syntaxTree(state).iterate({
    enter: (ref) => {
      const name = ref.name;
      if (name === 'Table') {
        items.push({ kind: 'table', from: ref.from, to: ref.to, url: '', alt: '' });
        return false;
      }
      if (name === 'Image') {
        const node = ref.node;
        if (within(node, ['Table'])) return false;
        const marks = childrenNamed(node, 'LinkMark');
        const altFrom = marks[0]?.to ?? ref.from + 2;
        const altTo = marks[1]?.from ?? altFrom;
        items.push({
          kind: 'image',
          from: ref.from,
          to: ref.to,
          url: nodeUrl(state, node) ?? '',
          alt: state.sliceDoc(altFrom, altTo).replace(/\\([[\]\\])/g, '$1'),
        });
        return false;
      }
      // Inline-only containers can't hold tables; images live in paragraphs, headings, cells.
      if (name === 'FencedCode' || name === 'CodeBlock' || BLOCK_SOURCE.has(name)) return false;
      return;
    },
  });
  return items;
}

export function buildBlockDecorations(state: EditorState, items: BlockItem[]): DecorationSet {
  const sel = state.selection;
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  for (const it of items) {
    if (it.to > doc.length) continue;
    const revealed = touchesLines(state, sel, it.from, it.to);
    if (it.kind === 'table') {
      if (revealed) continue;
      const a = doc.lineAt(it.from).from;
      const b = doc.lineAt(it.to).to;
      out.push(Decoration.replace({ widget: new TableWidget(doc.sliceString(a, b)), block: true }).range(a, b));
    } else if (revealed) {
      out.push(
        Decoration.widget({ widget: new ImageWidget(it.url, it.alt, true), block: true, side: 1 }).range(doc.lineAt(it.to).to),
      );
    } else {
      out.push(Decoration.replace({ widget: new ImageWidget(it.url, it.alt, false) }).range(it.from, it.to));
    }
  }
  return Decoration.set(out, true);
}

const blockField = StateField.define<{ items: BlockItem[]; deco: DecorationSet }>({
  create(state) {
    const items = collectBlocks(state);
    return { items, deco: buildBlockDecorations(state, items) };
  },
  update(value, tr) {
    const treeChanged = syntaxTree(tr.state) !== syntaxTree(tr.startState);
    if (tr.docChanged || treeChanged) {
      const items = collectBlocks(tr.state);
      return { items, deco: buildBlockDecorations(tr.state, items) };
    }
    if (tr.selection) return { items: value.items, deco: buildBlockDecorations(tr.state, value.items) };
    return value;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

/* ---------- Links: Ctrl/Cmd+click opens ---------- */

/** The URL of the link at `pos`, if any. */
export function linkAt(state: EditorState, pos: number): string | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let n: SyntaxNode | null = tree.resolveInner(pos, side); n; n = n.parent) {
      if (n.name === 'Link' || n.name === 'Autolink' || n.name === 'Image') {
        const url = nodeUrl(state, n);
        if (url) return url;
      }
      if (n.name === 'URL' && n.parent?.name !== 'LinkReference') return state.sliceDoc(n.from, n.to);
    }
  }
  return null;
}

export function openUrl(url: string) {
  const href = /^www\./i.test(url) ? 'https://' + url : url;
  if (!/^(https?:|mailto:|\/)/i.test(href)) return;
  window.open(href, '_blank', 'noopener,noreferrer');
}

const linkClicks = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (e.button !== 0 || !(e.ctrlKey || e.metaKey)) return false;
    const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-href], a[href]');
    let url = el?.dataset.href ?? el?.getAttribute('href') ?? null;
    if (!url) {
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos === null) return false;
      url = linkAt(view.state, pos);
    }
    if (!url) return false;
    e.preventDefault();
    openUrl(url);
    return true;
  },
});

/** The live-preview extension (live mode only). */
export function livePreview(): Extension {
  return [livePlugin, blockField, linkClicks];
}
