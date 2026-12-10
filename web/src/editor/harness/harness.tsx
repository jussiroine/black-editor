/* Dev-only harness for the markdown editor: /editor-harness.html (not part of the production build).
   Query: ?note=sink|cli|docker|long  &mode=live|source  &mdx=1  &toolbar=0 */
import { StrictMode, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EditorView } from '@codemirror/view';
import '../../tokens.css';
import { MarkdownEditor, type EditorMode, type MarkdownEditorHandle } from '../MarkdownEditor';
import sink from './kitchen-sink.md?raw';
import cli from '@vendor/content/blog/mastering-azure-cli.mdx?raw';
import docker from '@vendor/content/blog/building-a-custom-container-based-api-using-docker-desktop-and-azure-app-service.mdx?raw';
import pi from '@vendor/content/blog/building-a-raspberry-pi-4-based-weather-monitoring-solution-using-ruuvitag-sensors-azure-iot-hub-and-azure-functions.mdx?raw';
import pg from '@vendor/content/blog/getting-started-with-azure-database-for-postgresql.mdx?raw';

const body = (src: string) => src.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, '');

const NOTES: Record<string, string> = {
  sink,
  cli: body(cli),
  docker: body(docker),
  long: [body(pi), body(pg), body(cli), sink].join('\n\n'),
};

const q = new URLSearchParams(location.search);

declare global {
  interface Window {
    harness: {
      text(): string;
      view(): EditorView | null;
      editor(): MarkdownEditorHandle | null;
      uploads: string[];
      errors: string[];
    };
  }
}

function Harness() {
  const [noteKey, setNoteKey] = useState(q.get('note') ?? 'sink');
  const [mode, setMode] = useState<EditorMode>((q.get('mode') as EditorMode) ?? 'live');
  const text = useRef(NOTES[noteKey] ?? '');
  const editor = useRef<MarkdownEditorHandle>(null);
  window.harness.text = () => text.current;
  window.harness.editor = () => editor.current;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100dvh' }}>
      <MarkdownEditor
        ref={editor}
        value={NOTES[noteKey] ?? ''}
        docKey={noteKey}
        onChange={(v) => {
          text.current = v;
        }}
        mode={mode}
        onModeChange={setMode}
        mdx={q.get('mdx') === '1'}
        toolbar={q.get('toolbar') !== '0'}
        uploadImage={async (file) => {
          window.harness.uploads.push(file.name);
          await new Promise((r) => setTimeout(r, Number(q.get('uploadDelay') ?? 600)));
          if (/fail/i.test(file.name)) throw new Error('upload failed');
          return { url: `https://jussiroineimg.blob.core.windows.net/img/2026/12/${file.name}` };
        }}
        uploadFile={async (file) => {
          window.harness.uploads.push(file.name);
          await new Promise((r) => setTimeout(r, Number(q.get('uploadDelay') ?? 600)));
          if (/fail/i.test(file.name)) throw new Error('upload failed');
          return { url: `https://jussiroineimg.blob.core.windows.net/img/files/2026/12/${file.name}` };
        }}
        onUploadError={(file) => window.harness.errors.push(file.name)}
        toolbarExtra={
          <select
            aria-label="Sample note"
            value={noteKey}
            onChange={(e) => {
              text.current = NOTES[e.target.value] ?? '';
              setNoteKey(e.target.value);
            }}
            style={{ font: '13px var(--sans)', color: 'var(--text-2)', background: 'var(--bg)', border: '1px solid var(--rule)', borderRadius: 6, height: 32 }}
          >
            {Object.keys(NOTES).map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        }
      />
    </div>
  );
}

window.harness = {
  text: () => '',
  view: () => {
    const el = document.querySelector<HTMLElement>('.cm-editor');
    return el ? EditorView.findFromDOM(el) : null;
  },
  editor: () => null,
  uploads: [],
  errors: [],
};

document.body.style.margin = '0';
document.body.style.background = 'var(--bg)';
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
