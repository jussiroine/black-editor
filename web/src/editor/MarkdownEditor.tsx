import { forwardRef, useImperativeHandle, useRef } from 'react';

/**
 * CONTRACT (stub). The real implementation is CodeMirror 6 with an Obsidian-style live preview.
 * The exported names and props below are the interface the editor page uses: keep them stable.
 */

export type EditorMode = 'live' | 'source';

export type EditorCommandName =
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'link'
  | 'h2'
  | 'h3'
  | 'quote'
  | 'bulletList'
  | 'orderedList'
  | 'taskList'
  | 'codeBlock'
  | 'table'
  | 'hr';

export interface MarkdownEditorHandle {
  focus(): void;
  /** Replace the selection with text (or insert at the cursor). */
  insertText(text: string): void;
  /** Insert ![alt](url) on its own line at the cursor. */
  insertImage(url: string, alt?: string): void;
  command(name: EditorCommandName): void;
}

export interface MarkdownEditorProps {
  /** The note BODY (no front matter). Read when docKey changes; later edits flow out through onChange. */
  value: string;
  /** Changing it replaces the document and resets undo history (another note was opened). */
  docKey: string;
  onChange(value: string): void;
  /** Upload a pasted, dropped or picked image; resolve to its public URL. */
  uploadImage(file: File): Promise<{ url: string }>;
  /** Called when an upload fails (the placeholder is removed). */
  onUploadError?(file: File, error: unknown): void;
  mode: EditorMode;
  /** Ctrl/Cmd+E asks to toggle the mode. */
  onModeChange?(mode: EditorMode): void;
  /** .mdx file: JSX/ESM lines are left as source. */
  mdx?: boolean;
  /** Show the formatting toolbar above the text. Default true. */
  toolbar?: boolean;
  /** Extra toolbar content at the end (e.g. a media library button). */
  toolbarExtra?: React.ReactNode;
  className?: string;
}

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(function MarkdownEditor(
  { value, docKey, onChange, className },
  ref,
) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const insert = (text: string) => {
    const el = ta.current;
    if (!el) return;
    el.setRangeText(text, el.selectionStart, el.selectionEnd, 'end');
    onChange(el.value);
  };
  useImperativeHandle(ref, () => ({
    focus: () => ta.current?.focus(),
    insertText: insert,
    insertImage: (url, alt = '') => insert(`\n![${alt}](${url})\n`),
    command: () => undefined,
  }));
  return <textarea key={docKey} ref={ta} className={className} defaultValue={value} onChange={(e) => onChange(e.target.value)} />;
});
