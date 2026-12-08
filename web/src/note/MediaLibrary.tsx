import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { IMAGE_TYPES, MAX_IMAGE_BYTES } from '@shared/api';
import type { ImageEntry } from '@shared/types';
import { api } from '../api';
import { fmtBytes } from '../browser/format';
import { Dialog } from '../Dialog';

const MONTH = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** "2026/12/" for the month of a YYYY-MM-DD date. */
export const monthPrefix = (date: string) => `${date.slice(0, 4)}/${date.slice(5, 7)}/`;

/** The current month and the 35 before it, plus `also` (the note's month) if older. */
function months(also: string): { prefix: string; label: string }[] {
  const now = new Date();
  const out: { prefix: string; label: string }[] = [];
  for (let i = 0; i < 36; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push({ prefix: monthPrefix(d.toISOString()), label: MONTH.format(d) });
  }
  if (also && !out.some((m) => m.prefix === also)) {
    const d = new Date(`${also.slice(0, 4)}-${also.slice(5, 7)}-01T00:00:00Z`);
    if (!Number.isNaN(d.getTime())) out.push({ prefix: also, label: MONTH.format(d) });
  }
  return out;
}

export type MediaMode = 'insert' | 'social';

export function MediaLibrary({
  open,
  mode,
  noteDate,
  onClose,
  onInsert,
  onUseAsImage,
}: {
  open: boolean;
  mode: MediaMode;
  /** YYYY-MM-DD: the note's month opens first, and uploads go there. */
  noteDate: string;
  onClose(): void;
  onInsert(url: string, alt: string): void;
  onUseAsImage(url: string): void;
}) {
  const noteMonth = monthPrefix(noteDate);
  const [prefix, setPrefix] = useState(noteMonth);
  const [images, setImages] = useState<ImageEntry[]>();
  const [error, setError] = useState<string>();
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<ImageEntry>();
  const [uploading, setUploading] = useState(0);
  const [reload, setReload] = useState(0);
  const options = useMemo(() => months(noteMonth), [noteMonth]);

  useEffect(() => {
    if (open) setPrefix(noteMonth);
  }, [open, noteMonth]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setImages(undefined);
    setError(undefined);
    api.images(prefix).then(
      (r) => live && setImages([...r.images].sort((a, b) => b.lastModified.localeCompare(a.lastModified))),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [open, prefix, reload]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (images ?? []).filter((i) => !q || i.name.toLowerCase().includes(q));
  }, [images, filter]);

  async function upload(files: File[]) {
    // Into the month on screen; the note's own date when that is the month.
    const date = prefix === noteMonth ? noteDate : `${prefix.slice(0, 4)}-${prefix.slice(5, 7)}-01`;
    const problems: string[] = [];
    let last: ImageEntry | undefined;
    for (const f of files) {
      if (!(IMAGE_TYPES as readonly string[]).includes(f.type)) {
        problems.push(`${f.name}: not a JPEG, PNG, GIF, WebP or AVIF image`);
        continue;
      }
      if (f.size > MAX_IMAGE_BYTES) {
        problems.push(`${f.name}: larger than 20 MB`);
        continue;
      }
      setUploading((n) => n + 1);
      try {
        const r = await api.uploadImage(f, date);
        last = { url: r.url, name: r.name, bytes: r.bytes, lastModified: new Date().toISOString() };
        setImages((cur) => [last!, ...(cur ?? []).filter((i) => i.name !== r.name)]);
      } catch (e) {
        problems.push(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setUploading((n) => n - 1);
      }
    }
    setError(problems.length ? problems.join('\n') : undefined);
    if (last) setSelected(last);
  }

  const close = () => {
    setSelected(undefined);
    setFilter('');
    onClose();
  };

  return (
    <Dialog open={open} onClose={close} title={mode === 'social' ? 'Choose a social image' : 'Media'} className="media-dialog">
      <div className="media-bar">
        <select className="field" aria-label="Month" value={prefix} onChange={(e) => setPrefix(e.target.value)}>
          {options.map((m) => (
            <option key={m.prefix} value={m.prefix}>
              {m.label}
              {m.prefix === noteMonth ? ' (this note)' : ''}
            </option>
          ))}
        </select>
        <input type="search" className="field media-filter" placeholder="Filter by name" aria-label="Filter images by name" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <UploadButton busy={uploading > 0} onFiles={(f) => void upload(f)} />
      </div>

      {error && (
        <div className="media-error" role="alert">
          {error.split('\n').map((l) => (
            <p key={l}>{l}</p>
          ))}
          <button type="button" className="btn btn-ghost btn-small" onClick={() => setReload((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}
      {!images && !error && <p className="muted">Loading…</p>}
      {images && visible.length === 0 && (
        <p className="muted media-empty">{images.length ? 'No image names match.' : `No images in img/${prefix} yet. Upload some, or pick another month.`}</p>
      )}
      {visible.length > 0 && (
        <ul className="media-grid" role="list" aria-label={`Images in ${prefix}`}>
          {visible.map((img) => (
            <li key={img.name}>
              <button
                type="button"
                className="media-thumb"
                aria-pressed={selected?.name === img.name}
                title={img.name}
                onClick={() => setSelected(img)}
              >
                <img src={img.url} alt="" loading="lazy" decoding="async" />
                <span className="media-name">{img.name.slice(img.name.lastIndexOf('/') + 1)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected && (
        <Selected
          key={selected.name}
          image={selected}
          mode={mode}
          onInsert={(alt) => {
            onInsert(selected.url, alt);
            close();
          }}
          onUseAsImage={() => {
            onUseAsImage(selected.url);
            close();
          }}
        />
      )}
    </Dialog>
  );
}

function UploadButton({ busy, onFiles }: { busy: boolean; onFiles(files: File[]): void }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="btn" disabled={busy} onClick={() => ref.current?.click()}>
        {busy ? 'Uploading…' : 'Upload'}
      </button>
      <input
        ref={ref}
        type="file"
        multiple
        hidden
        accept={IMAGE_TYPES.join(',')}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}

function Selected({ image, mode, onInsert, onUseAsImage }: { image: ImageEntry; mode: MediaMode; onInsert(alt: string): void; onUseAsImage(): void }) {
  const altId = useId();
  const [alt, setAlt] = useState('');
  const [copied, setCopied] = useState(false);
  const file = image.name.slice(image.name.lastIndexOf('/') + 1);
  const insert = (
    <button type="button" className={mode === 'insert' ? 'btn' : 'btn btn-ghost'} onClick={() => onInsert(alt.trim())}>
      Insert into note
    </button>
  );
  const social = (
    <button type="button" className={mode === 'social' ? 'btn' : 'btn btn-ghost'} onClick={onUseAsImage}>
      Use as social image
    </button>
  );
  return (
    <div className="media-selected" aria-label="Selected image">
      <img src={image.url} alt="" />
      <div className="media-selected-info">
        <p className="media-selected-name">
          <strong>{file}</strong> <span className="muted">{fmtBytes(image.bytes)}</span>
        </p>
        {mode === 'insert' && (
          <div className="fm-field">
            <label htmlFor={altId} className="fm-label">
              Alt text
            </label>
            <input
              id={altId}
              className="field"
              value={alt}
              placeholder="What the image shows"
              autoFocus
              onChange={(e) => setAlt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  onInsert(alt.trim());
                }
              }}
            />
          </div>
        )}
        <div className="media-actions">
          {mode === 'insert' ? [insert, social].map((b, i) => <span key={i}>{b}</span>) : [social, insert].map((b, i) => <span key={i}>{b}</span>)}
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              void navigator.clipboard?.writeText(image.url).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? 'Copied' : 'Copy URL'}
          </button>
        </div>
      </div>
    </div>
  );
}
