/**
 * Storage seam. The handlers talk to this interface; table-store.ts implements it with Azure Table
 * Storage and testing/memory-store.ts with plain maps. Keys follow the layout in shared/comments.ts.
 */
import type { CommentEntity, CommentStatus, InboxEntity } from '../../shared/comments';

export interface PurgeCandidate {
  noteId: string;
  id: string;
  status: CommentStatus;
  createdAt: string;
  moderatedAt: string;
}

export interface CommentsStore {
  /** Comments in one note's partition with this status, in any order. */
  listComments(noteId: string, status: CommentStatus): Promise<CommentEntity[]>;
  /** True when the note has a comment with this body hash created at or after `sinceIso`. */
  hasDuplicate(noteId: string, bodyHash: string, sinceIso: string): Promise<boolean>;
  createComment(entity: CommentEntity): Promise<void>;
  createInbox(entity: InboxEntity): Promise<void>;
  /** True when Guards has the `block` row with this row key (see blockKey()). */
  isBlocked(rowKey: string): Promise<boolean>;
  /** Lower-cased blocked words and phrases. */
  blockedWords(): Promise<string[]>;
  /** Adds one to a Guards rate counter (created at 1) and returns the new count. */
  increment(partitionKey: string, rowKey: string): Promise<number>;
  /**
   * Records `now` as the last ntfy push and returns true, unless the last push was less than
   * `cooldownMs` ago (or another request claimed it first): then false.
   */
  claimNotify(now: Date, cooldownMs: number): Promise<boolean>;

  // Nightly purge.
  listByStatus(statuses: readonly CommentStatus[]): Promise<PurgeCandidate[]>;
  /** Ids of owner replies to a comment. */
  listReplies(noteId: string, parentId: string): Promise<string[]>;
  deleteComment(noteId: string, id: string): Promise<void>;
  /** Deletes the Inbox row in every status partition; a missing row is fine. */
  deleteInbox(id: string): Promise<void>;
  /** Guards rate rows (`rate:*` partitions) last written before `before`. */
  listRateRows(before: Date): Promise<{ partitionKey: string; rowKey: string }[]>;
  deleteGuard(partitionKey: string, rowKey: string): Promise<void>;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** Rate windows in UTC: `m:<yyyymmddhh><m10>` (10 minutes) and `d:<yyyymmdd>` (day). */
export function rateWindows(now: Date): { tenMinutes: string; day: string } {
  const day = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const tenMinutes = `m:${day}${pad(now.getUTCHours())}${Math.floor(now.getUTCMinutes() / 10)}`;
  return { tenMinutes, day: `d:${day}` };
}

export const ratePartition = (ipHash: string) => `rate:${ipHash}`;
export const SITE_RATE_PARTITION = 'rate:site';
export const BLOCK_PARTITION = 'block';
export const META_PARTITION = 'meta';
export const NTFY_ROW = 'ntfy';
