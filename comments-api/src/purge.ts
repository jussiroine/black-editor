/**
 * Nightly clean-up: spam and rejected comments (with their Inbox rows and any owner replies) once they
 * are PURGE_AFTER_DAYS old, counted from moderation (or from posting when never moderated), and Guards
 * rate rows older than two days.
 */
import { PURGE_AFTER_DAYS } from '../../shared/comments';
import type { Logger } from './handlers';
import type { CommentsStore } from './store';

const DAY_MS = 86_400_000;
export const RATE_ROWS_MAX_AGE_DAYS = 2;

export interface PurgeResult {
  comments: number;
  replies: number;
  rateRows: number;
}

export async function purge(store: CommentsStore, now: Date, log?: Logger): Promise<PurgeResult> {
  const cutoff = new Date(now.getTime() - PURGE_AFTER_DAYS * DAY_MS).toISOString();
  const result: PurgeResult = { comments: 0, replies: 0, rateRows: 0 };

  const candidates = await store.listByStatus(['spam', 'rejected']);
  for (const c of candidates) {
    const since = c.moderatedAt || c.createdAt;
    if (!since || since >= cutoff) continue;
    for (const replyId of await store.listReplies(c.noteId, c.id)) {
      await store.deleteComment(c.noteId, replyId);
      result.replies++;
    }
    await store.deleteInbox(c.id);
    await store.deleteComment(c.noteId, c.id);
    result.comments++;
  }

  const rateCutoff = new Date(now.getTime() - RATE_ROWS_MAX_AGE_DAYS * DAY_MS);
  for (const row of await store.listRateRows(rateCutoff)) {
    await store.deleteGuard(row.partitionKey, row.rowKey);
    result.rateRows++;
  }

  log?.info(`purge: ${result.comments} comments, ${result.replies} replies, ${result.rateRows} rate rows`);
  return result;
}
