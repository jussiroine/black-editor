import {
  EditorSelection,
  EditorState,
  type ChangeSpec,
  type StateCommand,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { indentLess, indentMore } from '@codemirror/commands';
import { insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown';
import type { SyntaxNode, Tree } from '@lezer/common';
import type { EditorCommandName } from './MarkdownEditor';

/* Markdown editing commands. All are StateCommands ({state, dispatch}), so they run the same from
   the keymap, the toolbar, the component handle and the unit tests (no DOM needed). Every command
   edits the text in place: markdown is the source of truth, nothing is re-serialised. */

type Target = { state: EditorState; dispatch: (tr: Transaction) => void };

function tree(state: EditorState): Tree {
  return ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
}

const userEvent = 'input.format';

/* ---------- Inline marks: bold, italic, strike, code ---------- */

interface InlineSpec {
  marker: string;
  node: string;
  mark: string;
}

const INLINE: Record<'bold' | 'italic' | 'strike' | 'code', InlineSpec> = {
  bold: { marker: '**', node: 'StrongEmphasis', mark: 'EmphasisMark' },
  italic: { marker: '*', node: 'Emphasis', mark: 'EmphasisMark' },
  strike: { marker: '~~', node: 'Strikethrough', mark: 'StrikethroughMark' },
  code: { marker: '`', node: 'InlineCode', mark: 'CodeMark' },
};

/** The innermost node named `name` that contains [from, to]. */
function enclosing(t: Tree, from: number, to: number, name: string): SyntaxNode | null {
  for (let n: SyntaxNode | null = t.resolveInner(from, from === to ? 0 : 1); n; n = n.parent) {
    if (n.name === name && n.from <= from && n.to >= to) return n;
  }
  if (from === to) {
    for (let n: SyntaxNode | null = t.resolveInner(from, -1); n; n = n.parent) {
      if (n.name === name && n.from <= from && n.to >= to) return n;
    }
  }
  return null;
}

/** Wrap or unwrap the selection in an inline marker (toggle). */
export function toggleInline(kind: keyof typeof INLINE): StateCommand {
  const spec = INLINE[kind];
  return ({ state, dispatch }) => {
    const t = tree(state);
    const m = spec.marker;
    const tr = state.changeByRange((range) => {
      // 1. Inside an existing node of this kind: remove its marks.
      const node = enclosing(t, range.from, range.to, spec.node);
      if (node) {
        const open = node.firstChild;
        const close = node.lastChild;
        if (open && close && open.name === spec.mark && close.name === spec.mark && open.from !== close.from) {
          const changes = [
            { from: open.from, to: open.to },
            { from: close.from, to: close.to },
          ];
          const ol = open.to - open.from;
          const clamp = (p: number) => Math.max(open.from, Math.min(p - ol, close.from - ol));
          return { changes, range: EditorSelection.range(clamp(range.anchor), clamp(range.head)) };
        }
      }
      // 2. Empty selection: insert a pair and put the cursor between.
      if (range.empty) {
        return {
          changes: { from: range.from, insert: m + m },
          range: EditorSelection.cursor(range.from + m.length),
        };
      }
      // Trim whitespace at the edges (double-click often selects the trailing space).
      const text = state.sliceDoc(range.from, range.to);
      const lead = text.length - text.trimStart().length;
      const trail = text.length - text.trimEnd().length;
      let from = range.from + lead;
      let to = range.to - trail;
      if (from >= to) {
        from = range.from;
        to = range.to;
      }
      // 3. Markers just outside the selection: unwrap.
      const before = state.sliceDoc(from - m.length, from);
      const after = state.sliceDoc(to, to + m.length);
      const single = m.length === 1;
      const outerOk =
        !single || (state.sliceDoc(from - 2, from - 1) !== m && state.sliceDoc(to + 1, to + 2) !== m);
      if (before === m && after === m && outerOk) {
        return {
          changes: [
            { from: from - m.length, to: from },
            { from: to, to: to + m.length },
          ],
          range: EditorSelection.range(from - m.length, to - m.length),
        };
      }
      // 4. The selection itself starts and ends with the marker: unwrap inside.
      const inner = state.sliceDoc(from, to);
      if (inner.length >= 2 * m.length + 1 && inner.startsWith(m) && inner.endsWith(m)) {
        return {
          changes: [
            { from, to: from + m.length },
            { from: to - m.length, to },
          ],
          range: EditorSelection.range(from, to - 2 * m.length),
        };
      }
      // 5. Wrap.
      return {
        changes: [
          { from, insert: m },
          { from: to, insert: m },
        ],
        range: EditorSelection.range(from + m.length, to + m.length),
      };
    });
    dispatch(state.update(tr, { scrollIntoView: true, userEvent }));
    return true;
  };
}

/* ---------- Link ---------- */

export const URL_RE = /^(https?:\/\/|mailto:)[^\s<>"]+$/i;

export function isUrl(text: string): boolean {
  return URL_RE.test(text.trim());
}

/** Ctrl/Cmd+K: `[selection](|)`, or `[|](url)` when the selection is a URL, or `[|]()`. */
export const insertLink: StateCommand = ({ state, dispatch }) => {
  const tr = state.changeByRange((range) => {
    const text = state.sliceDoc(range.from, range.to);
    if (range.empty) {
      return { changes: { from: range.from, insert: '[]()' }, range: EditorSelection.cursor(range.from + 1) };
    }
    if (isUrl(text) && !text.includes('\n')) {
      return {
        changes: { from: range.from, to: range.to, insert: `[](${text.trim()})` },
        range: EditorSelection.cursor(range.from + 1),
      };
    }
    const insert = `[${text}]()`;
    return {
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.cursor(range.from + insert.length - 1),
    };
  });
  dispatch(state.update(tr, { scrollIntoView: true, userEvent }));
  return true;
};

/* ---------- Line prefixes: headings, quote, lists ---------- */

/** Indent, list marker, spacing and optional task box at the start of a line. */
export const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])([ \t]+|$)(\[[ xX]\][ \t]+)?/;
const HEADING_RE = /^(#{1,6})(?:[ \t]+|$)/;
const QUOTE_RE = /^ {0,3}> ?/;

/** Line numbers touched by the selection (a range ending at a line start excludes that line). */
function selectedLines(state: EditorState): number[] {
  const seen = new Set<number>();
  for (const r of state.selection.ranges) {
    const first = state.doc.lineAt(r.from).number;
    let last = state.doc.lineAt(r.to).number;
    if (!r.empty && last > first && state.doc.lineAt(r.to).from === r.to) last--;
    for (let n = first; n <= last; n++) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

/** Apply line changes; cursors and selections move with the text they were in. */
function dispatchLineChanges(target: Target, changes: ChangeSpec[], extra?: (s: EditorState) => ChangeSpec[]) {
  const { state, dispatch } = target;
  const cs = state.changes(changes);
  const sel = EditorSelection.create(
    state.selection.ranges.map((r) => EditorSelection.range(cs.mapPos(r.anchor, 1), cs.mapPos(r.head, 1))),
    state.selection.mainIndex,
  );
  let spec: TransactionSpec = { changes: cs, selection: sel };
  if (extra) {
    const mid = state.update(spec).state;
    const more = mid.changes(extra(mid));
    if (!more.empty) {
      spec = { changes: cs.compose(more), selection: sel.map(more, 1) };
    }
  }
  dispatch(state.update(spec, { scrollIntoView: true, userEvent }));
}

export function toggleHeading(level: number): StateCommand {
  return (target) => {
    const { state } = target;
    const lines = selectedLines(state).map((n) => state.doc.line(n));
    const hashes = '#'.repeat(level);
    const allAtLevel = lines.every((l) => HEADING_RE.exec(l.text)?.[1] === hashes);
    const changes: ChangeSpec[] = [];
    for (const l of lines) {
      const m = HEADING_RE.exec(l.text);
      if (allAtLevel) {
        if (m) changes.push({ from: l.from, to: l.from + m[0].length });
      } else if (m) {
        changes.push({ from: l.from, to: l.from + m[0].length, insert: hashes + ' ' });
      } else if (l.text.trim() !== '' || lines.length === 1) {
        changes.push({ from: l.from, insert: hashes + ' ' });
      }
    }
    dispatchLineChanges(target, changes);
    return true;
  };
}

export const toggleQuote: StateCommand = (target) => {
  const { state } = target;
  const lines = selectedLines(state).map((n) => state.doc.line(n));
  const nonBlank = lines.filter((l) => l.text.trim() !== '');
  const all = nonBlank.length > 0 && nonBlank.every((l) => QUOTE_RE.test(l.text));
  const changes: ChangeSpec[] = [];
  for (const l of lines) {
    if (all) {
      const m = QUOTE_RE.exec(l.text);
      if (m) changes.push({ from: l.from, to: l.from + m[0].length });
    } else {
      changes.push({ from: l.from, insert: l.text.trim() === '' ? '>' : '> ' });
    }
  }
  dispatchLineChanges(target, changes);
  return true;
};

type ListKind = 'bullet' | 'ordered' | 'task';

function lineListKind(text: string): ListKind | null {
  const m = LIST_RE.exec(text);
  if (!m || (m[3] === '' && text.length > (m[1]?.length ?? 0) + (m[2]?.length ?? 0))) return null;
  if (m[4] && /^[-*+]$/.test(m[2] ?? '')) return 'task';
  return /^\d/.test(m[2] ?? '') ? 'ordered' : 'bullet';
}

export function toggleList(kind: ListKind): StateCommand {
  return (target) => {
    const { state } = target;
    const lines = selectedLines(state).map((n) => state.doc.line(n));
    const items = lines.filter((l) => l.text.trim() !== '');
    if (items.length === 0 && lines.length === 1) items.push(lines[0]!);
    const all = items.length > 0 && items.every((l) => lineListKind(l.text) === kind);
    const changes: ChangeSpec[] = [];
    let n = 1;
    for (const l of items) {
      const m = LIST_RE.exec(l.text);
      const isList = lineListKind(l.text) !== null;
      const indent = isList ? m![1]! : (/^\s*/.exec(l.text)?.[0] ?? '');
      const prefixEnd = l.from + (isList ? m![0].length : indent.length);
      if (all) {
        changes.push({ from: l.from + indent.length, to: prefixEnd });
        continue;
      }
      const marker = kind === 'bullet' ? '- ' : kind === 'ordered' ? `${n++}. ` : '- [ ] ';
      // Keep a task's checked state when converting between task lists only.
      changes.push({ from: l.from + indent.length, to: prefixEnd, insert: marker });
    }
    dispatchLineChanges(target, changes, (s) => renumberChanges(s, s.selection.main.from, s.selection.main.to));
    return true;
  };
}

/* ---------- Blocks: code fence, table, rule, image ---------- */

export interface BlockInsert {
  from: number;
  to: number;
  insert: string;
  /** Where the inserted text starts in the new document. */
  textStart: number;
}

/**
 * Put `text` on its own lines at `pos`, with a blank line before and after when the neighbours are
 * not blank (so `---` never turns the previous paragraph into a setext heading). A blank current
 * line is reused; a cursor mid-line splits the paragraph.
 */
export function blockInsertion(state: EditorState, pos: number, text: string): BlockInsert {
  const doc = state.doc;
  const line = doc.lineAt(pos);
  const prevBlank = line.number === 1 || doc.line(line.number - 1).text.trim() === '';
  const nextBlank = line.number === doc.lines || doc.line(line.number + 1).text.trim() === '';
  if (line.text.trim() === '') {
    const before = prevBlank ? '' : '\n';
    const after = nextBlank ? '' : '\n';
    return { from: line.from, to: line.to, insert: before + text + after, textStart: line.from + before.length };
  }
  const head = line.text.slice(0, pos - line.from);
  const tail = line.text.slice(pos - line.from);
  if (tail.trim() === '') {
    const after = line.number < doc.lines && !nextBlank ? '\n' : '';
    return { from: line.to, to: line.to, insert: '\n\n' + text + after, textStart: line.to + 2 };
  }
  if (head.trim() === '') {
    const before = prevBlank ? '' : '\n';
    return { from: line.from, to: line.from, insert: before + text + '\n\n', textStart: line.from + before.length };
  }
  // Mid-line: split, dropping the space at the split point.
  const from = pos - (head.length - head.trimEnd().length);
  const to = pos + (tail.length - tail.trimStart().length);
  return { from, to, insert: '\n\n' + text + '\n\n', textStart: from + 2 };
}

function insertBlock(text: string, selFrom: number, selTo = selFrom): StateCommand {
  return ({ state, dispatch }) => {
    const b = blockInsertion(state, state.selection.main.head, text);
    dispatch(
      state.update({
        changes: { from: b.from, to: b.to, insert: b.insert },
        selection: EditorSelection.range(b.textStart + selFrom, b.textStart + selTo),
        scrollIntoView: true,
        userEvent,
      }),
    );
    return true;
  };
}

export const insertCodeBlock: StateCommand = (target) => {
  const { state, dispatch } = target;
  const sel = state.selection.main;
  if (sel.empty) return insertBlock('```\n\n```', 3)(target);
  // Fence the selected lines.
  const doc = state.doc;
  const first = doc.lineAt(sel.from);
  let last = doc.lineAt(sel.to);
  if (last.from === sel.to && last.number > first.number) last = doc.line(last.number - 1);
  const before = first.number > 1 && doc.line(first.number - 1).text.trim() !== '' ? '\n' : '';
  const after = last.number < doc.lines && doc.line(last.number + 1).text.trim() !== '' ? '\n' : '';
  dispatch(
    state.update({
      changes: [
        { from: first.from, insert: before + '```\n' },
        { from: last.to, insert: '\n```' + after },
      ],
      selection: EditorSelection.cursor(first.from + before.length + 3),
      scrollIntoView: true,
      userEvent,
    }),
  );
  return true;
};

export const TABLE_SKELETON = '| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |';

export const insertTable: StateCommand = insertBlock(TABLE_SKELETON, 2, 10);
export const insertRule: StateCommand = insertBlock('---', 3);

export function escapeAlt(alt: string): string {
  return alt.replace(/[[\]\\]/g, (c) => '\\' + c);
}

export function imageMarkdown(url: string, alt = ''): string {
  const safeUrl = /[\s()]/.test(url) ? `<${url}>` : url;
  return `![${escapeAlt(alt)}](${safeUrl})`;
}

/** [text](url): a link to a file attachment. */
export function fileLinkMarkdown(url: string, text: string): string {
  const safeUrl = /[\s()]/.test(url) ? `<${url}>` : url;
  return `[${escapeAlt(text)}](${safeUrl})`;
}

/** Insert [text](url) on its own line at the cursor. */
export function insertFileLinkCommand(url: string, text: string): StateCommand {
  const md = fileLinkMarkdown(url, text);
  return insertBlock(md, md.length);
}

/** Insert ![alt](url) on its own line at the cursor. */
export function insertImageCommand(url: string, alt = ''): StateCommand {
  const md = imageMarkdown(url, alt);
  return insertBlock(md, md.length);
}

/* ---------- Ordered list renumbering ---------- */

/** Changes that renumber every ordered list overlapping [from, to] from its first item's number. */
export function renumberChanges(state: EditorState, from: number, to: number): ChangeSpec[] {
  const t = tree(state);
  const changes: ChangeSpec[] = [];
  t.iterate({
    from: Math.max(0, from - 1),
    to: Math.min(state.doc.length, to + 1),
    enter: (n) => {
      if (n.name !== 'OrderedList') return;
      let num: number | null = null;
      for (let item = n.node.firstChild; item; item = item.nextSibling) {
        if (item.name !== 'ListItem') continue;
        const mark = item.getChild('ListMark');
        if (!mark) continue;
        const text = state.sliceDoc(mark.from, mark.to);
        const digits = /^\d+/.exec(text)?.[0] ?? '';
        if (num === null) num = parseInt(digits, 10);
        else {
          num++;
          if (String(num) !== digits) changes.push({ from: mark.from, to: mark.from + digits.length, insert: String(num) });
        }
      }
    },
  });
  return changes;
}

/** Transaction filter: after an edit that adds or removes lines, renumber the ordered lists it touched. */
export const renumberOnLineEdits = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !(tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('move'))) return tr;
  let lineEdit = false;
  let lo = Infinity;
  let hi = -Infinity;
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    if (inserted.lines > 1 || tr.startState.doc.lineAt(fromA).number !== tr.startState.doc.lineAt(toA).number) {
      lineEdit = true;
    }
    lo = Math.min(lo, fromB);
    hi = Math.max(hi, toB);
  });
  if (!lineEdit) return tr;
  const st = tr.state;
  const changes = renumberChanges(st, lo, hi);
  if (changes.length === 0) return tr;
  return [tr, { changes, sequential: true }];
});

/* ---------- List indent / outdent ---------- */

function indentWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    if (ch === ' ') w++;
    else if (ch === '\t') w += 4 - (w % 4);
    else break;
  }
  return w;
}

function leadingWs(text: string): string {
  return /^[ \t]*/.exec(text)?.[0] ?? '';
}

/** Tab / Shift+Tab on list items: move the item (with its children) one level in or out. */
export function shiftListItems(dir: 1 | -1): StateCommand {
  return (target) => {
    const { state } = target;
    const doc = state.doc;
    const lines = selectedLines(state);
    const listLines = lines.filter((n) => lineListKind(doc.line(n).text) !== null);
    if (listLines.length === 0) return false;
    const changes: ChangeSpec[] = [];
    const done = new Set<number>();
    for (const n of listLines) {
      if (done.has(n)) continue;
      const line = doc.line(n);
      const w = indentWidth(line.text);
      let newIndent: number | null = null;
      // Previous list lines decide the target column.
      let sibling: { indent: number; content: number } | null = null;
      let parent: number | null = null;
      for (let p = n - 1; p >= 1; p--) {
        const pt = doc.line(p).text;
        if (pt.trim() === '') continue;
        const pm = LIST_RE.exec(pt);
        const pw = indentWidth(pt);
        if (pm && lineListKind(pt)) {
          if (pw === w && !sibling) sibling = { indent: pw, content: pw + pm[0].length - pm[1]!.length - (pm[4]?.length ?? 0) };
          if (pw < w) {
            parent = pw;
            break;
          }
          if (pw === w) break;
        } else if (pw <= w) break;
      }
      if (dir > 0) {
        if (!sibling) {
          done.add(n);
          continue; // the first item of a list can't become a child of nothing
        }
        newIndent = sibling.content;
      } else {
        if (w === 0) {
          done.add(n);
          continue;
        }
        newIndent = parent ?? 0;
      }
      const delta = newIndent - w;
      // The item and its children: following lines indented deeper than the item.
      const block = [n];
      for (let c = n + 1; c <= doc.lines; c++) {
        const ct = doc.line(c).text;
        if (ct.trim() === '') {
          // A blank line continues the item only if the next non-blank line is deeper.
          let k = c + 1;
          while (k <= doc.lines && doc.line(k).text.trim() === '') k++;
          if (k > doc.lines || indentWidth(doc.line(k).text) <= w) break;
          continue;
        }
        if (indentWidth(ct) <= w) break;
        block.push(c);
      }
      for (const b of block) {
        done.add(b);
        const bl = doc.line(b);
        const ws = leadingWs(bl.text);
        const width = indentWidth(bl.text);
        const target = Math.max(0, width + delta);
        changes.push({ from: bl.from, to: bl.from + ws.length, insert: ' '.repeat(target) });
      }
      // An ordered item that starts a new nested list starts at 1.
      if (dir > 0) {
        const m = LIST_RE.exec(line.text);
        if (m && /^\d/.test(m[2]!)) {
          let startsList = true;
          for (let p = n - 1; p >= 1; p--) {
            const pt = doc.line(p).text;
            if (pt.trim() === '') continue;
            const pw = indentWidth(pt);
            if (pw === newIndent && lineListKind(pt)) startsList = false;
            if (pw <= newIndent || lineListKind(pt)) break;
          }
          const digits = /^\d+/.exec(m[2]!)![0];
          if (startsList && digits !== '1') {
            const at = line.from + m[1]!.length;
            changes.push({ from: at, to: at + digits.length, insert: '1' });
          }
        }
      }
    }
    if (changes.length === 0) return true;
    const lo = doc.line(listLines[0]!).from;
    const hi = doc.line(listLines[listLines.length - 1]!).to;
    dispatchLineChanges(target, changes, (s) => {
      const a = Math.max(0, Math.min(lo, s.doc.length));
      return renumberChanges(s, a, Math.min(s.doc.length, hi + 200));
    });
    return true;
  };
}

function inFencedCode(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (n.name === 'FencedCode' || n.name === 'CodeBlock') return true;
  }
  return false;
}

/** Tab: lists indent, code indents; elsewhere the key is consumed without inserting anything. */
export const tabCommand: StateCommand = (target) => {
  if (shiftListItems(1)(target)) return true;
  if (inFencedCode(target.state, target.state.selection.main.head)) return indentMore(target);
  return true;
};

export const shiftTabCommand: StateCommand = (target) => {
  if (shiftListItems(-1)(target)) return true;
  if (inFencedCode(target.state, target.state.selection.main.head)) return indentLess(target);
  return true;
};

/* ---------- Enter ---------- */

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

function inListItem(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null = tree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (n.name === 'ListItem') return true;
  }
  return false;
}

/**
 * Enter continues lists and quotes (lang-markdown). Enter on an empty top-level item ends the list
 * with a blank line, so the next paragraph isn't swallowed by the list as a lazy continuation.
 */
export const enterCommand: StateCommand = (target) => {
  const { state, dispatch } = target;
  const sel = state.selection;
  if (sel.ranges.length === 1 && sel.main.empty) {
    const line = state.doc.lineAt(sel.main.head);
    if (sel.main.head === line.to && line.number > 1 && /^([-*+]|\d{1,9}[.)])([ \t]+\[[ xX]\])?[ \t]*$/.test(line.text)) {
      const prev = state.doc.line(line.number - 1);
      if (prev.text.trim() !== '' && inListItem(state, line.from)) {
        dispatch(
          state.update({
            changes: { from: line.from, to: line.to, insert: '\n' },
            selection: EditorSelection.cursor(line.from + 1),
            scrollIntoView: true,
            userEvent: 'input',
          }),
        );
        return true;
      }
    }
  }
  return continueMarkup(target);
};

/* ---------- Task toggle (checkbox clicks) ---------- */

/** Toggle the `[ ]` / `[x]` whose `[` is at `pos`. */
export function toggleTaskAt(state: EditorState, pos: number): TransactionSpec | null {
  const box = state.sliceDoc(pos, pos + 3);
  if (!/^\[[ xX]\]$/.test(box)) return null;
  const checked = box[1] !== ' ';
  return { changes: { from: pos + 1, to: pos + 2, insert: checked ? ' ' : 'x' }, userEvent: 'input.toggle' };
}

/* ---------- By name ---------- */

export const COMMANDS: Record<EditorCommandName, StateCommand> = {
  bold: toggleInline('bold'),
  italic: toggleInline('italic'),
  strike: toggleInline('strike'),
  code: toggleInline('code'),
  link: insertLink,
  h2: toggleHeading(2),
  h3: toggleHeading(3),
  quote: toggleQuote,
  bulletList: toggleList('bullet'),
  orderedList: toggleList('ordered'),
  taskList: toggleList('task'),
  codeBlock: insertCodeBlock,
  table: insertTable,
  hr: insertRule,
};

