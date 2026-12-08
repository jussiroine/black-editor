import { useEffect, useState } from 'react';
import type { NoteFileResponse, NotesIndexResponse, TopicInfo } from '@shared/types';
import { api } from '../api';
import { ErrorPanel } from '../ErrorPanel';
import { navigate } from '../route';
import { fmtDate } from './format';

/** Read-only view of a note's raw file (phase 1; the editor replaces it in phase 2). */
export function NoteView({ id, index, topics }: { id: string; index: NotesIndexResponse; topics: TopicInfo[] }) {
  const note = index.notes.find((n) => n.id === id);
  const [file, setFile] = useState<NoteFileResponse>();
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    let live = true;
    setFile(undefined);
    setError(undefined);
    api.note(id).then(
      (f) => live && setFile(f),
      (e: unknown) => live && setError(e),
    );
    return () => {
      live = false;
    };
  }, [id]);

  const labels = new Map(topics.map((t) => [t.slug, t.label]));

  return (
    <article className="note-view">
      <p>
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            history.length > 1 ? history.back() : navigate('/');
          }}
        >
          ← All notes
        </a>
      </p>
      {note && (
        <header className="note-view-head">
          <h1>
            {note.title}
            {note.draft && <span className="badge">Draft</span>}
          </h1>
          <p className="note-meta">
            <time dateTime={note.date}>{fmtDate(note.date)}</time>
            {note.tags.map((t) => (
              <span key={t}>{labels.get(t) ?? t}</span>
            ))}
            <span>
              {note.minutes} min · {note.words} words
            </span>
            <code>{note.path}</code>
          </p>
          {note.urlPath && (
            <p className="links">
              <a href={note.url.prod} target="_blank" rel="noreferrer">
                jussiroine.com{note.urlPath}
              </a>
              <a href={note.url.dev} target="_blank" rel="noreferrer">
                Dev site
              </a>
            </p>
          )}
          {note.issues.length > 0 && (
            <ul className="issues">
              {note.issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          )}
        </header>
      )}
      {error !== undefined && <ErrorPanel error={error} />}
      {!file && error === undefined && <p className="muted">Loading…</p>}
      {file && <pre className="source">{file.text}</pre>}
    </article>
  );
}
