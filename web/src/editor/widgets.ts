import { EditorSelection } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import { LIST_RE, toggleTaskAt } from './commands';

/* Widgets for the live preview. Each draws from the CSS tokens (editor.css) and maps clicks back to
   positions in the markdown with view.posAtDOM, so nothing depends on positions captured at build
   time (they go stale as the document changes). */

const IMG_ORIGIN = 'https://jussiroineimg.blob.core.windows.net';

/** Site-relative image paths (/img/...) are served from Blob Storage in production. */
export function resolveImageUrl(url: string): string {
  if (url.startsWith('/img/')) return IMG_ORIGIN + url;
  return url;
}

/* ---------- List prefix: bullet, number, task box ---------- */

export class ListPrefixWidget extends WidgetType {
  /** label: '•' for bullets, '1.' for ordered items, '' for a bare task. checked: null when not a task. */
  constructor(
    readonly label: string,
    readonly checked: boolean | null,
  ) {
    super();
  }
  eq(other: ListPrefixWidget) {
    return other.label === this.label && other.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-md-li-prefix';
    if (this.checked === null) {
      wrap.classList.add(this.label === '•' ? 'cm-md-li-bullet' : 'cm-md-li-number');
      wrap.textContent = this.label;
      wrap.setAttribute('aria-hidden', 'true');
      return wrap;
    }
    wrap.classList.add('cm-md-li-task');
    if (this.label !== '•') {
      const num = document.createElement('span');
      num.className = 'cm-md-li-number';
      num.textContent = this.label + ' ';
      wrap.append(num);
    }
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'cm-md-task';
    box.checked = this.checked;
    box.tabIndex = -1;
    box.setAttribute('aria-label', this.checked ? 'Done; click to mark not done' : 'Not done; click to mark done');
    box.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleTaskFromDom(view, wrap);
    });
    box.addEventListener('click', (e) => e.preventDefault());
    wrap.append(box);
    return wrap;
  }
  ignoreEvent(e: Event) {
    // Let the editor place the cursor for clicks on the bullet itself; the checkbox handles its own.
    return this.checked !== null && (e.target as HTMLElement | null)?.tagName === 'INPUT';
  }
}

function toggleTaskFromDom(view: EditorView, dom: HTMLElement) {
  const pos = view.posAtDOM(dom);
  const line = view.state.doc.lineAt(pos);
  const m = LIST_RE.exec(line.text);
  if (!m || !m[4]) return;
  const at = line.from + m[1]!.length + m[2]!.length + m[3]!.length;
  const spec = toggleTaskAt(view.state, at);
  if (spec) view.dispatch(spec);
}

/* ---------- Horizontal rule ---------- */

export class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-md-hr';
    el.setAttribute('role', 'separator');
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

/* ---------- Images ---------- */

export class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
    /** Shown under its own source line (the cursor is on it), rather than in place of it. */
    readonly below: boolean,
  ) {
    super();
  }
  eq(other: ImageWidget) {
    return other.url === this.url && other.alt === this.alt && other.below === this.below;
  }
  get estimatedHeight() {
    return this.below ? 320 : -1;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement(this.below ? 'div' : 'span');
    wrap.className = 'cm-md-image' + (this.below ? ' cm-md-image--below' : '');
    if (!this.url) {
      // An upload placeholder: ![Uploading name…]()
      wrap.classList.add('cm-md-image--pending');
      wrap.textContent = this.alt || 'Image';
      return wrap;
    }
    const img = document.createElement('img');
    img.alt = this.alt;
    img.title = this.alt || this.url;
    img.decoding = 'async';
    img.loading = 'lazy';
    img.draggable = false;
    img.addEventListener('load', () => view.requestMeasure());
    img.addEventListener('error', () => {
      wrap.replaceChildren(brokenImage(this.alt, this.url));
      wrap.classList.add('cm-md-image--broken');
      view.requestMeasure();
    });
    img.src = resolveImageUrl(this.url);
    wrap.append(img);
    return wrap;
  }
  ignoreEvent() {
    // In place: a click puts the cursor on the line, which reveals the source.
    return this.below;
  }
}

function brokenImage(alt: string, url: string) {
  const el = document.createElement('span');
  el.className = 'cm-md-image-missing';
  el.title = url;
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML =
    '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m21 16-5-5-9 9"/>';
  el.append(icon, document.createTextNode(alt ? alt : 'Image not found'));
  return el;
}

/* ---------- Tables ---------- */

type Align = 'left' | 'center' | 'right' | null;

interface Cell {
  text: string;
  /** Offset of the cell's text from the start of the table source. */
  offset: number;
}

/** Split a GFM table row into cells, honouring escaped pipes and code spans. */
export function splitRow(line: string, lineOffset: number): Cell[] {
  const cells: Cell[] = [];
  let i = 0;
  const n = line.length;
  while (i < n && /\s/.test(line[i]!)) i++;
  if (line[i] === '|') i++;
  let start = i;
  let inCode = 0;
  const push = (end: number) => {
    const raw = line.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    cells.push({ text: raw.trim(), offset: lineOffset + start + lead });
  };
  for (; i < n; i++) {
    const ch = line[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (line[i + run] === '`') run++;
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      i += run - 1;
      continue;
    }
    if (ch === '|' && inCode === 0) {
      push(i);
      start = i + 1;
    }
  }
  if (line.slice(start).trim() !== '') push(n);
  return cells;
}

export interface ParsedTable {
  align: Align[];
  head: Cell[];
  rows: Cell[][];
}

export function parseTable(src: string): ParsedTable | null {
  const lines = src.split('\n');
  if (lines.length < 2) return null;
  let offset = 0;
  const offsets = lines.map((l) => {
    const o = offset;
    offset += l.length + 1;
    return o;
  });
  const head = splitRow(lines[0]!, 0);
  const delim = splitRow(lines[1]!, offsets[1]!);
  const align: Align[] = delim.map((c) => {
    const t = c.text;
    const l = t.startsWith(':');
    const r = t.endsWith(':');
    return l && r ? 'center' : r ? 'right' : l ? 'left' : null;
  });
  const rows = lines.slice(2).filter((l) => l.trim() !== '').map((l, i) => splitRow(l, offsets[i + 2]!));
  return { align, head, rows };
}

export class TableWidget extends WidgetType {
  constructor(readonly source: string) {
    super();
  }
  eq(other: TableWidget) {
    return other.source === this.source;
  }
  get estimatedHeight() {
    return 44 * (this.source.split('\n').length - 1);
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-table';
    const parsed = parseTable(this.source);
    if (!parsed) {
      wrap.textContent = this.source;
      return wrap;
    }
    const table = document.createElement('table');
    const cols = parsed.head.length;
    const row = (cells: Cell[], tag: 'th' | 'td') => {
      const tr = document.createElement('tr');
      for (let c = 0; c < cols; c++) {
        const cell = cells[c];
        const el = document.createElement(tag);
        const a = parsed.align[c];
        if (a) el.style.textAlign = a;
        if (cell) {
          el.dataset.offset = String(cell.offset);
          renderInline(cell.text, el);
        } else {
          const last = cells[cells.length - 1];
          if (last) el.dataset.offset = String(last.offset + last.text.length);
        }
        tr.append(el);
      }
      return tr;
    };
    const thead = document.createElement('thead');
    thead.append(row(parsed.head, 'th'));
    const tbody = document.createElement('tbody');
    for (const r of parsed.rows) tbody.append(row(r, 'td'));
    table.append(thead, tbody);
    wrap.append(table);
    wrap.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const target = (e.target as HTMLElement).closest<HTMLElement>('[data-offset]');
      if ((e.target as HTMLElement).closest('a') && (e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const base = view.posAtDOM(wrap);
      const off = target ? Number(target.dataset.offset) : 0;
      view.dispatch({ selection: EditorSelection.cursor(Math.min(base + off, view.state.doc.length)), scrollIntoView: true });
      view.focus();
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

/* ---------- A small, safe inline renderer for table cells ---------- */

const INLINE_RE =
  /(`+)([\s\S]*?[^`])\1(?!`)|!\[([^\]]*)\]\(([^)\s]*)[^)]*\)|\[([^\]]+)\]\(([^)\s]*)[^)]*\)|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*\s][^*]*)\*|(?<![\w])_([^_\s][^_]*)_(?![\w])|\\([\\`*_{}[\]()#+\-.!|~<>])|<br\s*\/?>/g;

/** Render GFM inline markup as DOM (text nodes only; no HTML from the document is parsed). */
export function renderInline(text: string, into: HTMLElement) {
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const i = m.index ?? 0;
    if (i > last) into.append(text.slice(last, i));
    last = i + m[0].length;
    if (m[1]) {
      const code = document.createElement('code');
      code.textContent = m[2]!.trim() === '' ? m[2]! : m[2]!.replace(/^ (.*) $/, '$1');
      into.append(code);
    } else if (m[4] !== undefined && m[0].startsWith('!')) {
      const img = document.createElement('img');
      img.alt = m[3] ?? '';
      img.src = resolveImageUrl(m[4]);
      into.append(img);
    } else if (m[5] !== undefined) {
      const a = document.createElement('a');
      a.href = m[6] ?? '';
      a.title = m[6] ?? '';
      renderInline(m[5], a);
      into.append(a);
    } else if (m[7] !== undefined || m[8] !== undefined) {
      const s = document.createElement('strong');
      renderInline(m[7] ?? m[8]!, s);
      into.append(s);
    } else if (m[9] !== undefined) {
      const s = document.createElement('del');
      renderInline(m[9], s);
      into.append(s);
    } else if (m[10] !== undefined || m[11] !== undefined) {
      const s = document.createElement('em');
      renderInline(m[10] ?? m[11]!, s);
      into.append(s);
    } else if (m[12] !== undefined) {
      into.append(m[12]);
    } else {
      into.append(document.createElement('br'));
    }
  }
  if (last < text.length) into.append(text.slice(last));
}
