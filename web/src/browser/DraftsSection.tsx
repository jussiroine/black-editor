import { useEffect, useState } from 'react';
import { slug as githubSlug } from 'github-slugger';
import type { DraftSummary, NotesIndexResponse } from '@shared/types';
import { api, isNotFound } from '../api';
import { ConfirmButton } from '../note/fields';
import { listUnsynced, removeLocal } from '../note/localDrafts';
import { draftPath, linkTo, notePath } from '../route';
import { fmtWhen } from './format';

const SHOW = 5;

interface Row extends DraftSummary {
  /** Only in this browser's storage: the server never confirmed it. */
  localOnly?: boolean;
}

/** Where a draft opens: new notes at /drafts/<id> until their first site publish, then as the note. */
export function draftHref(d: DraftSummary, index: NotesIndexResponse): string {
  if (d.isNew) return draftPath(d.id);
  const note = index.notes.find((n) => n.path === d.path);
  if (note) return notePath(note.id);
  if (!d.id.startsWith('new-')) return notePath(d.id);
  const stem = d.path.slice(d.path.lastIndexOf('/') + 1).replace(/\.(md|mdx)$/i, '');
  return notePath(githubSlug(stem));
}

export function useDrafts() {
  const [drafts, setDrafts] = useState<Row[]>();
  const [error, setError] = useState<string>();
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    api.drafts().then(
      (list) => {
        if (!live) return;
        const ids = new Set(list.map((d) => d.id));
        const local: Row[] = listUnsynced()
          .filter((l) => !ids.has(l.id))
          .map((l) => ({ id: l.id, path: l.path, title: l.title, updatedAt: l.savedAt, baseSha: l.baseSha, isNew: l.baseSha === null, localOnly: true }));
        setDrafts([...local, ...list]);
        setError(undefined);
      },
      (e: unknown) => {
        if (!live) return;
        setDrafts(listUnsynced().map((l) => ({ id: l.id, path: l.path, title: l.title, updatedAt: l.savedAt, baseSha: l.baseSha, isNew: l.baseSha === null, localOnly: true })));
        setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [n]);
  return { drafts, error, reload: () => setN((x) => x + 1), setDrafts };
}

export function DraftsSection({ index, drafts, error, onDeleted }: { index: NotesIndexResponse; drafts: Row[] | undefined; error?: string; onDeleted(id: string): void }) {
  const [failed, setFailed] = useState<string>();
  const [all, setAll] = useState(false);
  if (!drafts?.length && !error) return null;
  const shown = all ? drafts : drafts?.slice(0, SHOW);

  async function remove(d: Row) {
    try {
      if (!d.localOnly) await api.deleteDraft(d.id);
    } catch (e) {
      if (!isNotFound(e)) {
        setFailed(`Could not delete “${d.title || 'Untitled note'}”: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    removeLocal(d.id);
    onDeleted(d.id);
  }

  return (
    <section className="drafts" aria-labelledby="drafts-h">
      <h2 id="drafts-h" className="section-h">
        Drafts <span className="muted">{drafts?.length ?? 0}</span>
      </h2>
      {error && <p className="fm-warn">Drafts could not be loaded from the server ({error}); showing the ones kept on this device.</p>}
      {failed && (
        <p className="fm-error" role="alert">
          {failed}
        </p>
      )}
      {drafts && drafts.length > 0 && (
        <ul className="draft-list" role="list">
          {shown!.map((d) => {
            const href = draftHref(d, index);
            return (
              <li key={d.id} className="draft-row">
                <a className="draft-main" href={href} onClick={linkTo(href)}>
                  <span className="note-title">
                    {d.title || 'Untitled note'}
                    <span className="badge">{d.isNew ? 'New' : 'Edit'}</span>
                    {d.localOnly && <span className="badge badge-warn">This device only</span>}
                  </span>
                  <span className="note-meta">
                    <span>Saved {fmtWhen(d.updatedAt)}</span>
                    <span>{d.path.slice(d.path.lastIndexOf('/') + 1)}</span>
                  </span>
                </a>
                <ConfirmButton confirmLabel="Delete draft?" onConfirm={() => void remove(d)}>
                  Delete
                </ConfirmButton>
              </li>
            );
          })}
        </ul>
      )}
      {drafts && drafts.length > SHOW && (
        <button type="button" className="btn btn-ghost btn-small drafts-more" onClick={() => setAll(!all)} aria-expanded={all}>
          {all ? 'Show fewer' : `Show all ${drafts.length} drafts`}
        </button>
      )}
    </section>
  );
}
