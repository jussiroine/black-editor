import { useEffect, useState } from 'react';
import { SETUP_PATH } from '@shared/api';
import type { Me, NotesIndexResponse, PublicConfig, TopicInfo } from '@shared/types';
import { api } from './api';
import { NotesBrowser } from './browser/NotesBrowser';
import { NewNote } from './note/NewNote';
import { NotePage } from './note/NotePage';
import { ErrorPanel } from './ErrorPanel';
import { navigate, useRoute } from './route';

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
  const editing = route.name !== 'browser';

  useEffect(() => {
    api.me().then(setMe, () => undefined);
    api.config().then(setConfig, () => undefined);
    api.topics().then(setTopics, () => undefined);
    loadNotes();
  }, []);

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
        {route.name === 'new' ? (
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
