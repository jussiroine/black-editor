import { useEffect, useState } from 'react';
import { newNoteText } from '@shared/frontmatter';
import { draftPath, navigate } from '../route';
import { writeLocal } from './localDrafts';
import { newDraftId, pathFor, todayUtc } from './model';

/**
 * /new: start a draft new-<random> from the site template and open /drafts/<id>.
 * The draft is written to this device first; the editor sends it to the server right away.
 */
export function NewNote() {
  const [id] = useState(newDraftId);
  useEffect(() => {
    writeLocal({
      id,
      path: pathFor('untitled', 'md'),
      baseSha: null,
      text: newNoteText({ title: '', date: todayUtc() }),
      title: '',
      savedAt: new Date().toISOString(),
      synced: false,
    });
    navigate(draftPath(id), { replace: true });
  }, [id]);
  return <p className="muted">Starting a new note…</p>;
}
