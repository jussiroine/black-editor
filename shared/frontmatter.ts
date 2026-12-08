/**
 * Lossless front matter handling for note files.
 *
 * Markdown is the source of truth: a note is never re-serialised. `split` cuts a file into four
 * strings that `join` puts back byte for byte, and `patch` rewrites only the line(s) of the one
 * key that changed, so key order, quoting, comments and unknown legacy keys (author, readTime, …)
 * survive every edit. Pure and dependency-light: used by the SPA (and usable by the server).
 */
import YAML, { isMap, isScalar, isSeq, Scalar, type Node, type Pair } from 'yaml';

export interface FrontMatterParts {
  /** Optional BOM and the opening fence line, e.g. "---\n". '' when the file has no front matter. */
  before: string;
  /** The YAML between the fences, including its last newline. */
  yaml: string;
  /** The closing fence line and any blank lines after it, e.g. "---\n\n". */
  after: string;
  /** Everything else: the note body. */
  body: string;
}

const OPEN = /^﻿?---[ \t]*\r?\n/;
const CLOSE = /^---[ \t]*(?:\r?\n|$)/gm;
const BLANK_LINES = /^(?:\r?\n)*/;

/** Cut a file into before + yaml + after + body. join(split(x)) === x for every input. */
export function split(text: string): FrontMatterParts {
  const open = OPEN.exec(text);
  if (!open) return { before: '', yaml: '', after: '', body: text };
  const start = open[0].length;
  CLOSE.lastIndex = start;
  const close = CLOSE.exec(text);
  if (!close) return { before: '', yaml: '', after: '', body: text };
  const fenceEnd = close.index + close[0].length;
  const blank = BLANK_LINES.exec(text.slice(fenceEnd))?.[0] ?? '';
  return {
    before: open[0],
    yaml: text.slice(start, close.index),
    after: text.slice(close.index, fenceEnd + blank.length),
    body: text.slice(fenceEnd + blank.length),
  };
}

export function join(p: FrontMatterParts): string {
  return p.before + p.yaml + p.after + p.body;
}

export function hasFrontMatter(p: FrontMatterParts): boolean {
  return p.before !== '';
}

/** Replace the YAML, adding fences when the file had none (newline style follows the body). */
export function withYaml(p: FrontMatterParts, yaml: string): FrontMatterParts {
  if (hasFrontMatter(p)) return { ...p, yaml };
  const nl = p.body.includes('\r\n') ? '\r\n' : '\n';
  return { ...p, before: `---${nl}`, yaml, after: `---${nl}${p.body ? nl : ''}` };
}

export interface ParsedYaml {
  data: Record<string, unknown>;
  /** First YAML error, one line, or undefined when the block parses to a mapping. */
  error?: string;
}

/** Parse the front matter to a plain object. An empty block is {}. */
export function parseYaml(yaml: string): ParsedYaml {
  const doc = YAML.parseDocument(yaml);
  if (doc.errors.length) {
    const e = doc.errors[0]!;
    const line = e.linePos?.[0]?.line;
    const message = e.message.split('\n')[0]!.replace(/ at line \d+, column \d+:?$/, '');
    return { data: {}, error: `${line ? `Line ${line}: ` : ''}${message}` };
  }
  const js: unknown = doc.toJS();
  if (js == null) return { data: {} };
  if (typeof js !== 'object' || Array.isArray(js)) return { data: {}, error: 'Front matter must be a mapping of key: value lines' };
  return { data: js as Record<string, unknown> };
}

export type FrontMatterValue = string | boolean | string[] | undefined;

/** The order the site's schema lists its keys in; new keys are inserted at their place in it. */
export const KEY_ORDER = ['title', 'slug', 'date', 'summary', 'tags', 'description', 'image', 'draft'] as const;
/** Keys the site requires: an empty value is written ("") rather than removed. */
const REQUIRED = new Set(['title', 'date']);

const STRINGIFY = { lineWidth: 0, flowCollectionPadding: false } as const;

/**
 * Set one top-level key, changing only that key's line(s).
 * `undefined` removes the key; so do '' and [] for optional keys.
 * Throws when the YAML does not parse (fix it in the YAML tab first).
 */
export function patch(yaml: string, key: string, value: FrontMatterValue): string {
  const crlf = yaml.includes('\r\n');
  const src = crlf ? yaml.replace(/\r\n/g, '\n') : yaml;
  const out = patchLf(src, key, value);
  return crlf ? out.replace(/\n/g, '\r\n') : out;
}

function isEmpty(value: FrontMatterValue): boolean {
  return value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

function patchLf(src: string, key: string, value: FrontMatterValue): string {
  const doc = YAML.parseDocument(src);
  if (doc.errors.length) throw new Error(`Front matter does not parse: ${doc.errors[0]!.message.split('\n')[0]}`);
  const remove = value === undefined || (isEmpty(value) && !REQUIRED.has(key));
  const contents = doc.contents;

  if (contents == null) {
    if (remove) return src;
    return ensureNewline(src) + renderPair(key, value!, null);
  }
  if (!isMap(contents) || contents.flow) {
    // Not a block mapping: nothing line-based to preserve, so fall back to the Document API.
    if (!isMap(contents)) throw new Error('Front matter must be a mapping of key: value lines');
    if (remove) doc.delete(key);
    else doc.set(key, value);
    return doc.toString(STRINGIFY);
  }

  const pairs = contents.items as Pair<Node, Node | null>[];
  const index = pairs.findIndex((p) => isScalar(p.key) && String(p.key.value) === key);

  if (index >= 0) {
    const pair = pairs[index]!;
    const [start, end] = region(src, pair);
    if (remove) return src.slice(0, start) + src.slice(end);
    let text = renderPair(key, value!, pair.value);
    // Keep a comment that trailed a one-line value: `date: 2020-01-01 # moved`.
    const valueEnd = pair.value?.range?.[1];
    if (valueEnd !== undefined && !text.slice(0, -1).includes('\n')) {
      const comment = /^[ \t]+#[^\n]*/.exec(src.slice(valueEnd, end))?.[0];
      if (comment) text = text.slice(0, -1) + comment + '\n';
    }
    return src.slice(0, start) + text + src.slice(end);
  }

  if (remove) return src;
  const text = renderPair(key, value!, null);
  const at = insertionPoint(src, pairs, key);
  if (at === src.length) return ensureNewline(src) + text;
  return src.slice(0, at) + text + src.slice(at);
}

/** [start, end) of a pair's lines: from the key to the end of the value's last line, newline included. */
function region(src: string, pair: Pair<Node, Node | null>): [number, number] {
  const keyRange = pair.key.range!;
  let start = keyRange[0];
  while (start > 0 && src[start - 1] !== '\n') start--;
  let end = pair.value?.range?.[2] ?? keyRange[2];
  if (end < keyRange[2]) end = keyRange[2];
  if (end > 0 && src[end - 1] !== '\n') {
    const nl = src.indexOf('\n', end);
    end = nl < 0 ? src.length : nl + 1;
  }
  return [start, end];
}

/** Where a new key goes: after the nearest earlier schema key, else before the nearest later one, else at the end. */
function insertionPoint(src: string, pairs: Pair<Node, Node | null>[], key: string): number {
  const order = KEY_ORDER as readonly string[];
  const pos = order.indexOf(key);
  if (pos < 0) return pairs.length ? region(src, pairs[pairs.length - 1]!)[1] : src.length;
  const find = (k: string) => pairs.find((p) => isScalar(p.key) && String(p.key.value) === k);
  for (let i = pos - 1; i >= 0; i--) {
    const p = find(order[i]!);
    if (p) return region(src, p)[1];
  }
  for (let i = pos + 1; i < order.length; i++) {
    const p = find(order[i]!);
    if (p) return region(src, p)[0];
  }
  return pairs.length ? region(src, pairs[pairs.length - 1]!)[1] : src.length;
}

function ensureNewline(s: string): string {
  return s === '' || s.endsWith('\n') ? s : `${s}\n`;
}

const KEEP_SCALAR_TYPES = new Set<string>([Scalar.PLAIN, Scalar.QUOTE_SINGLE, Scalar.QUOTE_DOUBLE]);

/** "key: value\n", styled like the node it replaces (quote style, flow or block list). */
function renderPair(key: string, value: Exclude<FrontMatterValue, undefined>, previous: Node | null): string {
  const doc = new YAML.Document({ [key]: value });
  const node = doc.get(key, true) as Node | undefined;
  if (isScalar(node) && typeof value === 'string' && isScalar(previous) && previous.type && KEEP_SCALAR_TYPES.has(previous.type)) {
    // yaml falls back to a quoted style when plain would not round-trip.
    node.type = previous.type;
  }
  if (isSeq(node)) node.flow = isSeq(previous) ? Boolean(previous.flow) : true;
  return doc.toString(STRINGIFY);
}

export interface NewNote {
  title: string;
  /** YYYY-MM-DD */
  date: string;
  tags?: string[];
  summary?: string;
}

/** The text of a new note: `date` unquoted and date-only, tags as a flow list, no slug (the id comes from the file name). */
export function newNoteText({ title, date, tags = [], summary }: NewNote): string {
  let yaml = '';
  yaml = patch(yaml, 'title', title);
  yaml = patch(yaml, 'date', date);
  yaml = patch(yaml, 'summary', summary?.trim() || undefined);
  yaml = patch(yaml, 'tags', tags);
  return `---\n${yaml}---\n\n`;
}
