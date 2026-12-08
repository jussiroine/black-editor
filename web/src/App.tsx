import { useEffect, useState } from 'react';
import { SETUP_PATH } from '@shared/api';
import type { Me, NotesIndexResponse, PublicConfig, TopicInfo } from '@shared/types';
import { api } from './api';
import { NotesBrowser } from './browser/NotesBrowser';
import { NoteView } from './browser/NoteView';
import { ErrorPanel } from './ErrorPanel';
import { navigate, useRoute } from './route';

type Load<T> = { state: 'loading' } | { state: 'ok'; data: T } | { state: 'error'; error: unknown };

export function App() {
  const route = useRoute();
  const [me, setMe] = useState<Me>();
  const [config, setConfig] = useState<PublicConfig>();
  const [topics, setTopics] = useState<TopicInfo[]>([]);
  const [notes, setNotes] = useState<Load<NotesIndexResponse>>({ state: 'loading' });

  const loadNotes = () => {
    setNotes({ state: 'loading' });
    api.notes().then(
      (data) => setNotes({ state: 'ok', data }),
      (error: unknown) => setNotes({ state: 'error', error }),
    );
  };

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

      <main className="main">
        {notes.state === 'loading' && <p className="muted">Loading notes…</p>}
        {notes.state === 'error' && <ErrorPanel error={notes.error} onRetry={loadNotes} />}
        {notes.state === 'ok' &&
          (route.name === 'note' ? (
            <NoteView id={route.id} index={notes.data} topics={topics} />
          ) : (
            <NotesBrowser index={notes.data} topics={topics} onRefresh={loadNotes} />
          ))}
      </main>
    </div>
  );
}
