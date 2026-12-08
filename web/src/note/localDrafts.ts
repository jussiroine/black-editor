/**
 * A copy of every draft on this device (localStorage), written on each change, so a dropped
 * network or a closed tab loses nothing. `synced` turns true once the server has the same text.
 */
import type { DraftSaveRequest } from '@shared/types';

export interface LocalDraft extends DraftSaveRequest {
  id: string;
  /** ISO time of the last local change. */
  savedAt: string;
  /** True when the server has this exact text. */
  synced: boolean;
}

const PREFIX = 'black-editor:draft:';

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined; // disabled (private mode, policy)
  }
}

export function readLocal(id: string): LocalDraft | undefined {
  const raw = storage()?.getItem(PREFIX + id);
  if (!raw) return undefined;
  try {
    const d = JSON.parse(raw) as LocalDraft;
    return typeof d.text === 'string' ? { ...d, id } : undefined;
  } catch {
    return undefined;
  }
}

export function writeLocal(d: LocalDraft): void {
  try {
    storage()?.setItem(PREFIX + d.id, JSON.stringify(d));
  } catch {
    // quota: the server copy still exists
  }
}

export function removeLocal(id: string): void {
  storage()?.removeItem(PREFIX + id);
}

export function markSynced(id: string, text: string): void {
  const d = readLocal(id);
  if (d && d.text === text) writeLocal({ ...d, synced: true });
}

/** Drafts with changes the server has not confirmed: shown in the browser as "on this device only". */
export function listUnsynced(): LocalDraft[] {
  const s = storage();
  if (!s) return [];
  const out: LocalDraft[] = [];
  for (let i = 0; i < s.length; i++) {
    const key = s.key(i);
    if (!key?.startsWith(PREFIX)) continue;
    const d = readLocal(key.slice(PREFIX.length));
    if (d && !d.synced) out.push(d);
  }
  return out.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

/**
 * Which text to open with, given what the server and this device have.
 * The local copy wins only when it holds changes the server never confirmed and is newer.
 */
export function pickLocal(local: LocalDraft | undefined, server: { text: string; updatedAt: string } | undefined): LocalDraft | undefined {
  if (!local || local.synced) return undefined;
  if (!server) return local;
  if (local.text === server.text) return undefined;
  return local.savedAt > server.updatedAt ? local : undefined;
}
