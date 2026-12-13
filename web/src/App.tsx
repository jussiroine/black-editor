import { useEffect, useRef, useState } from 'react';
import { SETUP_PATH } from '@shared/api';
import type { Me, NotesIndexResponse, PublicConfig, TopicInfo } from '@shared/types';
import { api } from './api';
import { NotesBrowser } from './browser/NotesBrowser';
import { CommentsPage } from './comments/CommentsPage';
import { useCommentCounts } from './comments/useCommentCounts';
import { NewNote } from './note/NewNote';
import { NotePage } from './note/NotePage';
import { ErrorPanel } from './ErrorPanel';
import { linkTo, navigate, useRoute } from './route';

type Load<T> = { state: 'loading' } | { state: 'ok'; data: T } | { state: 'error'; error: unknown };

export function App() {
  const route = useRoute();
  const [me, setMe] = useState<Me>();
  const [config, setConfig] = useState<PublicConfig>();
  const [topics, setTopics] = useState<TopicInfo[]>([]);
  const [notes, setNotes] = useState<Load<NotesIndexResponse>>({ state: 'loading' });

  /** Load the index; a refresh keeps showing the current one until the new one arrives. */
  const loadNotes = () => {
    setNotes((cur) => (cur.state === 'ok' ? cur : { state: 'loading' }));
    api.notes().then(
      (data) => setNotes({ state: 'ok', data }),
      (error: unknown) => setNotes((cur) => (cur.state === 'ok' ? cur : { state: 'error', error })),
    );
  };
  const editing = route.name !== 'browser' && route.name !== 'comments';
  const comments = useCommentCounts();
  // The comments page doesn't need the notes index (or GitHub): load it on the first page that does.
  const needsNotes = route.name !== 'comments';
  const notesRequested = useRef(false);

  useEffect(() => {
    api.me().then(setMe, () => undefined);
    api.config().then(setConfig, () => undefined);
    api.topics().then(setTopics, () => undefined);
  }, []);

  useEffect(() => {
    if (!needsNotes || notesRequested.current) return;
    notesRequested.current = true;
    loadNotes();
  }, [needsNotes]);

  const pending = comments.counts?.pending ?? 0;

  return (
    <div className="shell">
      <header className="topbar">
        <a
          className="brand"
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigate('/');
          }}
        >
          Black Editor
        </a>
        <nav className="topnav" aria-label="Sections">
          <a href="/" onClick={linkTo('/')} aria-current={route.name === 'comments' ? undefined : 'page'}>
            Notes
          </a>
          <a href="/comments" onClick={linkTo('/comments')} aria-current={route.name === 'comments' ? 'page' : undefined}>
            Comments
            {pending > 0 && (
              <>
                <span className="nav-badge" aria-hidden="true">
                  {pending > 99 ? '99+' : pending}
                </span>
                <span className="visually-hidden">, {pending} waiting</span>
              </>
            )}
          </a>
        </nav>
        <span className="topbar-meta">
          {config && (
            <span title="Repository and branch">
              {config.repo}@{config.branch}
            </span>
          )}
          {me && <span>{me.name}</span>}
          <a href={SETUP_PATH}>GitHub App</a>
        </span>
      </header>

      <main className={editing ? 'main main-wide' : 'main'}>
        {route.name === 'comments' ? (
          <CommentsPage counts={comments.counts} onChanged={comments.refresh} />
        ) : route.name === 'new' ? (
          <NewNote />
        ) : (
          <>
            {notes.state === 'loading' && <p className="muted">Loading notes…</p>}
            {notes.state === 'error' && <ErrorPanel error={notes.error} onRetry={loadNotes} />}
            {notes.state === 'ok' &&
              (route.name === 'note' || route.name === 'draft' ? (
                <NotePage
                  key={`${route.name}:${route.id}`}
                  kind={route.name}
                  id={route.id}
                  index={notes.data}
                  topics={topics}
                  config={config}
                  onIndexChanged={loadNotes}
                />
              ) : (
                <NotesBrowser index={notes.data} topics={topics} onRefresh={loadNotes} />
              ))}
          </>
        )}
      </main>
    </div>
  );
}
