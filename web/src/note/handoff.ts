import type { PublishResult } from '@shared/types';

/**
 * In-memory hand-over between editor pages: after a new note's first site publish the route
 * moves from /drafts/<draftId> to /notes/<id>, and the new page picks up the draft id and the
 * publish result here (the server keeps them too; this just saves a lookup and a flash).
 */
const map = new Map<string, { draftId: string; publish?: PublishResult }>();

export const handoff = {
  set: (noteId: string, v: { draftId: string; publish?: PublishResult }) => void map.set(noteId, v),
  /** Not consumed on read: StrictMode runs the loader effect twice. */
  get: (noteId: string) => map.get(noteId),
};
