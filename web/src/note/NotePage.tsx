import { useEffect, useState } from 'react';
import type { Draft, NoteFileResponse, NotesIndexResponse, PublicConfig, PublishResult, TopicInfo } from '@shared/types';
import { api, isNotFound } from '../api';
import { ErrorPanel } from '../ErrorPanel';
import { linkTo, navigate, notePath } from '../route';
import { handoff } from './handoff';
import { pickLocal, readLocal } from './localDrafts';
import { isNewDraftId, noteIdFor } from './model';
import { NoteEditor } from './NoteEditor';
import { parseYaml, split } from '@shared/frontmatter';

/** Everything the editor opens with. */
export interface Loaded {
  draftId: string;
  text: string;
  path: string;
  baseSha: string | null;
  /** The note as it is on the site branch (absent for a new note). */
  file?: NoteFileResponse;
  /** The draft the server has, if any. */
  draft?: Draft;
  /** Set when the text came from this device's unsynced copy. */
  restoredAt?: string;
  /** Save right away (a restored local copy, a brand-new draft). */
  dirty: boolean;
  lastPublish?: PublishResult;
}

const settle = <T,>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

async function findDraft(id: string, file: NoteFileResponse | undefined): Promise<Draft | undefined> {
  const hint = handoff.get(id)?.draftId;
  const direct = await settle(api.draft(hint ?? id));
  if (direct.ok) return direct.value;
  if (!isNotFound(direct.error)) throw direct.error;
  if (!file) return undefined;
  // A new note keeps its new-… draft id after its first publish: find it by path.
  const list = await settle(api.drafts());
  const match = list.ok ? list.value.find((d) => d.path === file.path) : undefined;
  return match ? api.draft(match.id) : undefined;
}

async function loadNote(id: string): Promise<Loaded> {
  const fileRes = await settle(api.note(id));
  if (!fileRes.ok && !isNotFound(fileRes.error)) throw fileRes.error;
  const file = fileRes.ok ? fileRes.value : undefined;
  let draft: Draft | undefined;
  try {
    draft = await findDraft(id, file);
  } catch (e) {
    if (!file) throw e;
    // The drafts store is unreachable: still open the note itself.
  }
  const draftId = draft?.id ?? handoff.get(id)?.draftId ?? id;
  const local = pickLocal(readLocal(draftId), draft);
  if (!file && !draft && !local) throw new Error(`There is no note "${id}" on the site branch.`);
  const lastPublish = draft?.lastPublish ?? handoff.get(id)?.publish;
  if (local) {
    return { draftId, text: local.text, path: local.path, baseSha: local.baseSha, file, draft, restoredAt: local.savedAt, dirty: true, lastPublish };
  }
  if (draft) return { draftId, text: draft.text, path: draft.path, baseSha: draft.baseSha, file, draft, dirty: false, lastPublish };
  return { draftId, text: file!.text, path: file!.path, baseSha: file!.blobSha, file, dirty: false, lastPublish };
}

/** /drafts/<id>: a new note's draft. Returns a route to go to instead when it is an existing note's. */
async function loadDraft(id: string): Promise<Loaded | { redirect: string }> {
  if (!isNewDraftId(id)) return { redirect: notePath(id) };
  const res = await settle(api.draft(id));
  if (!res.ok && !isNotFound(res.error) && !readLocal(id)) throw res.error;
  const draft = res.ok ? res.value : undefined;
  const local = pickLocal(readLocal(id), draft);
  if (draft && draft.baseSha !== null && !local) {
    // Published to the site already: edit it as the note it now is.
    const noteId = noteIdFor(draft.path, parseYaml(split(draft.text).yaml).data);
    handoff.set(noteId, { draftId: id, publish: draft.lastPublish });
    return { redirect: notePath(noteId) };
  }
  if (local) return { draftId: id, text: local.text, path: local.path, baseSha: local.baseSha, draft, restoredAt: draft ? local.savedAt : undefined, dirty: true, lastPublish: draft?.lastPublish };
  if (draft) return { draftId: id, text: draft.text, path: draft.path, baseSha: draft.baseSha, draft, dirty: false, lastPublish: draft.lastPublish };
  throw new Error('This draft does not exist. It may have been published or discarded.');
}

export function NotePage({
  kind,
  id,
  index,
  topics,
  config,
  onIndexChanged,
}: {
  kind: 'note' | 'draft';
  id: string;
  index: NotesIndexResponse;
  topics: TopicInfo[];
  config: PublicConfig | undefined;
  onIndexChanged(): void;
}) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoaded(undefined);
    setError(undefined);
    (kind === 'note' ? loadNote(id) : loadDraft(id)).then(
      (r) => {
        if (!live) return;
        if ('redirect' in r) navigate(r.redirect, { replace: true });
        else setLoaded(r);
      },
      (e: unknown) => live && setError(e),
    );
    return () => {
      live = false;
    };
  }, [kind, id, attempt]);

  if (error !== undefined) {
    return (
      <div className="note-page">
        <p>
          <a href="/" onClick={linkTo('/')}>
            ← Notes
          </a>
        </p>
        <ErrorPanel error={error} onRetry={() => setAttempt((n) => n + 1)} />
      </div>
    );
  }
  if (!loaded) return <p className="muted note-page">Loading…</p>;
  return (
    <NoteEditor
      key={loaded.draftId}
      loaded={loaded}
      routeKind={kind}
      index={index}
      topics={topics}
      config={config}
      onIndexChanged={onIndexChanged}
      onReload={() => setAttempt((n) => n + 1)}
    />
  );
}

