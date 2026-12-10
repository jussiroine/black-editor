import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { EditorView } from '@codemirror/view';
import { COMMANDS, insertFileLinkCommand, insertImageCommand } from './commands';
import { isInlineImage, uploadFiles } from './paste';
import { createEditorState, langConf, languageExtension, modeConf, modeExtension, type EditorCallbacks } from './setup';
import { Toolbar } from './Toolbar';
import './editor.css';

/**
 * The note body editor: CodeMirror 6 with an Obsidian-style live preview ('live') or plain
 * highlighted markdown ('source'). The document is always the exact markdown text; the live mode
 * only decorates it. The exported names and props below are the interface the editor page uses:
 * keep them stable.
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
  /** Insert [text](url) (a file attachment) on its own line at the cursor. */
  insertFileLink(url: string, text: string): void;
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
  /**
   * Upload any other pasted, dropped or attached file; resolve to its public URL. It is inserted as a
   * [name](url) link. Without it, files that aren't images fail with onUploadError.
   */
  uploadFile?(file: File): Promise<{ url: string }>;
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

export const MarkdownEditor = forwardRef<MarkdownEditorHandle, MarkdownEditorProps>(function MarkdownEditor(props, ref) {
  const { docKey, mode, mdx = false, toolbar = true, toolbarExtra, className } = props;
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const latest = useRef(props);
  latest.current = props;

  // Callbacks read the latest props, so the extensions never need rebuilding for them.
  const callbacks = useRef<EditorCallbacks>({
    onChange: (text) => latest.current.onChange(text),
    toggleMode: () => {
      const p = latest.current;
      p.onModeChange?.(p.mode === 'live' ? 'source' : 'live');
    },
    upload: (file) => {
      const p = latest.current;
      if (isInlineImage(file)) return p.uploadImage(file);
      return p.uploadFile ? p.uploadFile(file) : Promise.reject(new Error('Only images can be uploaded here'));
    },
    onError: (file, error) => latest.current.onUploadError?.(file, error),
  }).current;

  // What the current EditorState was configured with, so the effects below only reconfigure on change.
  const applied = useRef({ mode, mdx });
  const makeState = () => {
    const p = latest.current;
    applied.current = { mode: p.mode, mdx: p.mdx ?? false };
    return createEditorState(p.value, { ...applied.current, callbacks });
  };

  // One EditorView per mount.
  useEffect(() => {
    const view = new EditorView({ state: makeState(), parent: host.current! });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Another note: a fresh state (document, selection and undo history).
  const shownKey = useRef(docKey);
  useEffect(() => {
    const view = viewRef.current;
    if (!view || shownKey.current === docKey) return;
    shownKey.current = docKey;
    view.setState(makeState());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  useEffect(() => {
    if (!viewRef.current || applied.current.mode === mode) return;
    applied.current.mode = mode;
    viewRef.current.dispatch({ effects: modeConf.reconfigure(modeExtension(mode)) });
  }, [mode]);

  useEffect(() => {
    if (!viewRef.current || applied.current.mdx === mdx) return;
    applied.current.mdx = mdx;
    viewRef.current.dispatch({ effects: langConf.reconfigure(languageExtension(mdx)) });
  }, [mdx]);

  const runCommand = (name: EditorCommandName) => {
    const view = viewRef.current;
    if (!view) return;
    COMMANDS[name](view);
    view.focus();
  };

  const pickFiles = (files: File[]) => {
    const view = viewRef.current;
    if (!view) return;
    void uploadFiles(view, files, view.state.selection.main.head, callbacks);
    view.focus();
  };

  useImperativeHandle(
    ref,
    () => ({
      focus: () => viewRef.current?.focus(),
      insertText: (text) => {
        const view = viewRef.current;
        if (!view) return;
        view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input' });
      },
      insertImage: (url, alt = '') => {
        const view = viewRef.current;
        if (!view) return;
        insertImageCommand(url, alt)(view);
      },
      insertFileLink: (url, text) => {
        const view = viewRef.current;
        if (!view) return;
        insertFileLinkCommand(url, text)(view);
      },
      command: runCommand,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return (
    <div className={`be-editor be-editor--${mode}${className ? ' ' + className : ''}`}>
      {toolbar && (
        <Toolbar
          mode={mode}
          onCommand={runCommand}
          onImages={pickFiles}
          onFiles={latest.current.uploadFile ? pickFiles : undefined}
          onMode={(m) => {
            if (m !== latest.current.mode) latest.current.onModeChange?.(m);
          }}
          extra={toolbarExtra}
        />
      )}
      <div className="be-editor__host" ref={host} />
    </div>
  );
});
