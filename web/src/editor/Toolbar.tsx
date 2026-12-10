import { useRef, type ReactNode } from 'react';
import { ATTACHMENT_EXTENSIONS } from '@shared/api';
import type { EditorCommandName, EditorMode } from './MarkdownEditor';

/* A quiet formatting bar: 32px hit areas, Slate icons, Code Ground on hover (no shadows, one blue
   for the selected mode). Buttons keep focus in the editor (mousedown is prevented). */

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const mod = isMac ? '⌘' : 'Ctrl+';
const shift = isMac ? '⇧' : 'Shift+';

const svg = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);

const ICONS: Record<EditorCommandName | 'image' | 'attach', ReactNode> = {
  bold: <span className="be-tb__glyph be-tb__glyph--b">B</span>,
  italic: <span className="be-tb__glyph be-tb__glyph--i">I</span>,
  strike: <span className="be-tb__glyph be-tb__glyph--s">S</span>,
  code: svg(<path d="m8 7-5 5 5 5M16 7l5 5-5 5" />),
  link: svg(
    <>
      <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L12 5.6" />
      <path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2" />
    </>,
  ),
  h2: <span className="be-tb__glyph">H2</span>,
  h3: <span className="be-tb__glyph">H3</span>,
  quote: svg(
    <>
      <path d="M5 5v14" />
      <path d="M10 8h9M10 12h9M10 16h6" />
    </>,
  ),
  bulletList: svg(
    <>
      <path d="M10 6h10M10 12h10M10 18h10" />
      <circle cx="5" cy="6" r="1" fill="currentColor" />
      <circle cx="5" cy="12" r="1" fill="currentColor" />
      <circle cx="5" cy="18" r="1" fill="currentColor" />
    </>,
  ),
  orderedList: svg(
    <>
      <path d="M10 6h10M10 12h10M10 18h10" />
      <path d="M4 4.5h1.5V9M4 9h3" strokeWidth="1.5" />
      <path d="M4 15.2c.3-.8 2.9-1 2.9.6 0 1.2-2.9 2.3-2.9 3.7h3" strokeWidth="1.5" />
    </>,
  ),
  taskList: svg(
    <>
      <rect x="3.5" y="4" width="6" height="6" rx="1.5" />
      <path d="m4.8 16.6 1.6 1.6 3-3.2" />
      <path d="M13 7h8M13 17h8" />
    </>,
  ),
  codeBlock: svg(
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="m9.5 10-2 2 2 2M14.5 10l2 2-2 2" />
    </>,
  ),
  table: svg(
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="M3 9.5h18M3 14.5h18M9 9.5v10M15 9.5v10" />
    </>,
  ),
  hr: svg(<path d="M3 12h18" />),
  image: svg(
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="9" cy="10" r="1.7" />
      <path d="m21 16-5-5-9 9" />
    </>,
  ),
  attach: svg(<path d="m20 11.5-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />),
};

const GROUPS: { name: EditorCommandName; label: string; keys?: string }[][] = [
  [
    { name: 'bold', label: 'Bold', keys: `${mod}B` },
    { name: 'italic', label: 'Italic', keys: `${mod}I` },
    { name: 'strike', label: 'Strikethrough', keys: `${mod}${shift}X` },
    { name: 'code', label: 'Inline code', keys: `${mod}\`` },
    { name: 'link', label: 'Link', keys: `${mod}K` },
  ],
  [
    { name: 'h2', label: 'Heading 2' },
    { name: 'h3', label: 'Heading 3' },
    { name: 'quote', label: 'Quote' },
  ],
  [
    { name: 'bulletList', label: 'Bulleted list' },
    { name: 'orderedList', label: 'Numbered list' },
    { name: 'taskList', label: 'Task list' },
  ],
  [
    { name: 'codeBlock', label: 'Code block' },
    { name: 'table', label: 'Table' },
    { name: 'hr', label: 'Horizontal rule' },
  ],
];

export interface ToolbarProps {
  mode: EditorMode;
  onCommand(name: EditorCommandName): void;
  onImages(files: File[]): void;
  /** Attach files (links); the button is hidden without it. */
  onFiles?(files: File[]): void;
  onMode(mode: EditorMode): void;
  extra?: ReactNode;
}

const keep = (e: React.MouseEvent) => e.preventDefault();

export function Toolbar({ mode, onCommand, onImages, onFiles, onMode, extra }: ToolbarProps) {
  const file = useRef<HTMLInputElement>(null);
  const attachment = useRef<HTMLInputElement>(null);
  return (
    <div className="be-tb" role="toolbar" aria-label="Formatting">
      <div className="be-tb__scroll">
        {GROUPS.map((group, i) => (
          <div className="be-tb__group" key={i}>
            {group.map((b) => {
              const title = b.keys ? `${b.label} (${b.keys})` : b.label;
              return (
                <button key={b.name} type="button" className="be-tb__btn" aria-label={b.label} title={title} onMouseDown={keep} onClick={() => onCommand(b.name)}>
                  {ICONS[b.name]}
                </button>
              );
            })}
            {i === GROUPS.length - 1 && (
              <>
                <button type="button" className="be-tb__btn" aria-label="Insert image" title="Insert image (upload)" onMouseDown={keep} onClick={() => file.current?.click()}>
                  {ICONS.image}
                </button>
                <input
                  ref={file}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  onChange={(e) => {
                    const files = [...(e.target.files ?? [])];
                    e.target.value = '';
                    if (files.length) onImages(files);
                  }}
                />
                {onFiles && (
                  <>
                    <button type="button" className="be-tb__btn" aria-label="Attach file" title="Attach file (upload, inserted as a link)" onMouseDown={keep} onClick={() => attachment.current?.click()}>
                      {ICONS.attach}
                    </button>
                    <input
                      ref={attachment}
                      type="file"
                      accept={ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(',')}
                      multiple
                      hidden
                      onChange={(e) => {
                        const files = [...(e.target.files ?? [])];
                        e.target.value = '';
                        if (files.length) onFiles(files);
                      }}
                    />
                  </>
                )}
              </>
            )}
          </div>
        ))}
      </div>
      <div className="be-tb__end">
        <div className="be-tb__modes" role="group" aria-label={`Editor mode (${mod}E)`}>
          {(['live', 'source'] as const).map((m) => (
            <button
              key={m}
              type="button"
              className="be-tb__mode"
              aria-pressed={mode === m}
              title={`${m === 'live' ? 'Live preview' : 'Markdown source'} (${mod}E)`}
              onMouseDown={keep}
              onClick={() => onMode(m)}
            >
              {m === 'live' ? 'Live' : 'Source'}
            </button>
          ))}
        </div>
        {extra}
      </div>
    </div>
  );
}
