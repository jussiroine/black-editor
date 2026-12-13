/** In-memory CommentsStore for tests. Not bundled (only tests import it). */
import type { CommentEntity, CommentStatus, InboxEntity } from '../../../shared/comments';
import { BLOCK_PARTITION, META_PARTITION, NTFY_ROW, type CommentsStore, type PurgeCandidate } from '../store';

type GuardRow = Record<string, unknown> & { partitionKey: string; rowKey: string; timestamp: Date };

export class MemoryStore implements CommentsStore {
  comments = new Map<string, CommentEntity>();
  inbox = new Map<string, InboxEntity>();
  guards = new Map<string, GuardRow>();
  /** Timestamp given to Guards rows written from now on. */
  clock: () => Date = () => new Date();

  private static key(pk: string, rk: string) {
    return `${pk}\u0000${rk}`;
  }

  setGuard(row: { partitionKey: string; rowKey: string; timestamp?: Date; [k: string]: unknown }) {
    this.guards.set(MemoryStore.key(row.partitionKey, row.rowKey), { ...row, timestamp: row.timestamp ?? this.clock() });
  }

  getGuard(pk: string, rk: string): GuardRow | undefined {
    return this.guards.get(MemoryStore.key(pk, rk));
  }

  addComment(entity: CommentEntity) {
    this.comments.set(MemoryStore.key(entity.partitionKey, entity.rowKey), entity);
  }

  async listComments(noteId: string, status: CommentStatus) {
    return [...this.comments.values()].filter((c) => c.partitionKey === noteId && c.status === status);
  }

  async hasDuplicate(noteId: string, bodyHash: string, sinceIso: string) {
    return [...this.comments.values()].some(
      (c) => c.partitionKey === noteId && c.bodyHash === bodyHash && c.createdAt >= sinceIso,
    );
  }

  async createComment(entity: CommentEntity) {
    const key = MemoryStore.key(entity.partitionKey, entity.rowKey);
    if (this.comments.has(key)) throw Object.assign(new Error('conflict'), { statusCode: 409 });
    this.comments.set(key, entity);
  }

  async createInbox(entity: InboxEntity) {
    this.inbox.set(MemoryStore.key(entity.partitionKey, entity.rowKey), entity);
  }

  async isBlocked(rowKey: string) {
    return this.guards.has(MemoryStore.key(BLOCK_PARTITION, rowKey));
  }

  async blockedWords() {
    return [...this.guards.values()]
      .filter((g) => g.partitionKey === BLOCK_PARTITION && g.rowKey.startsWith('word:'))
      .map((g) => String(g.value ?? '').toLowerCase());
  }

  async increment(partitionKey: string, rowKey: string) {
    const row = this.getGuard(partitionKey, rowKey);
    const count = (typeof row?.count === 'number' ? row.count : 0) + 1;
    this.setGuard({ partitionKey, rowKey, count });
    return count;
  }

  async claimNotify(now: Date, cooldownMs: number) {
    const row = this.getGuard(META_PARTITION, NTFY_ROW);
    const last = typeof row?.lastSentAt === 'string' ? Date.parse(row.lastSentAt) : NaN;
    if (!Number.isNaN(last) && now.getTime() - last < cooldownMs) return false;
    this.setGuard({ partitionKey: META_PARTITION, rowKey: NTFY_ROW, lastSentAt: now.toISOString() });
    return true;
  }

  async listByStatus(statuses: readonly CommentStatus[]): Promise<PurgeCandidate[]> {
    return [...this.comments.values()]
      .filter((c) => statuses.includes(c.status))
      .map((c) => ({ noteId: c.partitionKey, id: c.rowKey, status: c.status, createdAt: c.createdAt, moderatedAt: c.moderatedAt }));
  }

  async listReplies(noteId: string, parentId: string) {
    return [...this.comments.values()].filter((c) => c.partitionKey === noteId && c.parentId === parentId).map((c) => c.rowKey);
  }

  async deleteComment(noteId: string, id: string) {
    this.comments.delete(MemoryStore.key(noteId, id));
  }

  async deleteInbox(id: string) {
    this.inbox.delete(MemoryStore.key('pending', id));
    this.inbox.delete(MemoryStore.key('spam', id));
  }

  async listRateRows(before: Date) {
    return [...this.guards.values()]
      .filter((g) => g.partitionKey.startsWith('rate:') && g.timestamp < before)
      .map((g) => ({ partitionKey: g.partitionKey, rowKey: g.rowKey }));
  }

  async deleteGuard(partitionKey: string, rowKey: string) {
    this.guards.delete(MemoryStore.key(partitionKey, rowKey));
  }
}
