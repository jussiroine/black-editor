/**
 * CommentsStore on Azure Table Storage, reached with the Function's managed identity (no keys, no
 * connection strings). The three tables are created by infra/modules/comments.bicep, not here.
 */
import { TableClient, odata, type TableEntityResult } from '@azure/data-tables';
import type { TokenCredential } from '@azure/identity';
import { TABLES, type CommentEntity, type CommentStatus, type InboxEntity } from '../../shared/comments';
import {
  BLOCK_PARTITION,
  META_PARTITION,
  NTFY_ROW,
  type CommentsStore,
  type PurgeCandidate,
} from './store';

const WORDS_TTL_MS = 60_000;
const MAX_RETRIES = 5;

function statusCode(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'statusCode' in error
    ? (error as { statusCode?: number }).statusCode
    : undefined;
}

async function ignoreNotFound(op: Promise<unknown>): Promise<void> {
  try {
    await op;
  } catch (error) {
    if (statusCode(error) !== 404) throw error;
  }
}

async function collect<T extends object>(iter: AsyncIterable<TableEntityResult<T>>): Promise<TableEntityResult<T>[]> {
  const out: TableEntityResult<T>[] = [];
  for await (const item of iter) out.push(item);
  return out;
}

export class TableStore implements CommentsStore {
  private readonly comments: TableClient;
  private readonly inbox: TableClient;
  private readonly guards: TableClient;
  private words: { list: string[]; expires: number } | undefined;

  constructor(tablesUrl: string, credential: TokenCredential) {
    this.comments = new TableClient(tablesUrl, TABLES.comments, credential);
    this.inbox = new TableClient(tablesUrl, TABLES.inbox, credential);
    this.guards = new TableClient(tablesUrl, TABLES.guards, credential);
  }

  async listComments(noteId: string, status: CommentStatus): Promise<CommentEntity[]> {
    const rows = await collect(
      this.comments.listEntities<CommentEntity>({
        queryOptions: { filter: odata`PartitionKey eq ${noteId} and status eq ${status}` },
      }),
    );
    return rows as CommentEntity[];
  }

  async hasDuplicate(noteId: string, bodyHash: string, sinceIso: string): Promise<boolean> {
    const iter = this.comments.listEntities<{ createdAt: string }>({
      queryOptions: {
        filter: odata`PartitionKey eq ${noteId} and bodyHash eq ${bodyHash} and createdAt ge ${sinceIso}`,
        select: ['createdAt'],
      },
    });
    for await (const _ of iter) return true;
    return false;
  }

  async createComment(entity: CommentEntity): Promise<void> {
    await this.comments.createEntity(entity);
  }

  async createInbox(entity: InboxEntity): Promise<void> {
    await this.inbox.createEntity(entity);
  }

  async isBlocked(rowKey: string): Promise<boolean> {
    try {
      await this.guards.getEntity(BLOCK_PARTITION, rowKey, { queryOptions: { select: ['kind'] } });
      return true;
    } catch (error) {
      if (statusCode(error) === 404) return false;
      throw error;
    }
  }

  async blockedWords(): Promise<string[]> {
    if (this.words && this.words.expires > Date.now()) return this.words.list;
    // Row keys `word:<encoded>`; ';' is the character after ':'.
    const rows = await collect(
      this.guards.listEntities<{ value?: string }>({
        queryOptions: {
          filter: odata`PartitionKey eq ${BLOCK_PARTITION} and RowKey ge ${'word:'} and RowKey lt ${'word;'}`,
          select: ['value'],
        },
      }),
    );
    const list = rows.map((r) => (r.value ?? '').toLowerCase()).filter(Boolean);
    this.words = { list, expires: Date.now() + WORDS_TTL_MS };
    return list;
  }

  async increment(partitionKey: string, rowKey: string): Promise<number> {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      let current: TableEntityResult<{ count?: number }> | undefined;
      try {
        current = await this.guards.getEntity<{ count?: number }>(partitionKey, rowKey);
      } catch (error) {
        if (statusCode(error) !== 404) throw error;
      }
      try {
        if (!current) {
          await this.guards.createEntity({ partitionKey, rowKey, count: 1 });
          return 1;
        }
        const count = (typeof current.count === 'number' ? current.count : 0) + 1;
        await this.guards.updateEntity({ partitionKey, rowKey, count }, 'Merge', { etag: current.etag });
        return count;
      } catch (error) {
        // 409: created by a concurrent request; 412: changed since read. Read again.
        const code = statusCode(error);
        if (code !== 409 && code !== 412) throw error;
      }
    }
    throw new Error('Rate counter contention');
  }

  async claimNotify(now: Date, cooldownMs: number): Promise<boolean> {
    let current: TableEntityResult<{ lastSentAt?: string }> | undefined;
    try {
      current = await this.guards.getEntity<{ lastSentAt?: string }>(META_PARTITION, NTFY_ROW);
    } catch (error) {
      if (statusCode(error) !== 404) throw error;
    }
    const last = current?.lastSentAt ? Date.parse(current.lastSentAt) : NaN;
    if (!Number.isNaN(last) && now.getTime() - last < cooldownMs) return false;
    const entity = { partitionKey: META_PARTITION, rowKey: NTFY_ROW, lastSentAt: now.toISOString() };
    try {
      if (current) await this.guards.updateEntity(entity, 'Merge', { etag: current.etag });
      else await this.guards.createEntity(entity);
      return true;
    } catch (error) {
      const code = statusCode(error);
      if (code === 409 || code === 412) return false; // Another request just claimed it.
      throw error;
    }
  }

  async listByStatus(statuses: readonly CommentStatus[]): Promise<PurgeCandidate[]> {
    const out: PurgeCandidate[] = [];
    for (const status of statuses) {
      const rows = await collect(
        this.comments.listEntities<{ status: CommentStatus; createdAt?: string; moderatedAt?: string }>({
          queryOptions: { filter: odata`status eq ${status}`, select: ['status', 'createdAt', 'moderatedAt'] },
        }),
      );
      for (const r of rows) {
        out.push({
          noteId: r.partitionKey ?? '',
          id: r.rowKey ?? '',
          status: r.status,
          createdAt: r.createdAt ?? '',
          moderatedAt: r.moderatedAt ?? '',
        });
      }
    }
    return out;
  }

  async listReplies(noteId: string, parentId: string): Promise<string[]> {
    const rows = await collect(
      this.comments.listEntities<object>({
        queryOptions: { filter: odata`PartitionKey eq ${noteId} and parentId eq ${parentId}`, select: ['RowKey'] },
      }),
    );
    return rows.map((r) => r.rowKey ?? '').filter(Boolean);
  }

  async deleteComment(noteId: string, id: string): Promise<void> {
    await ignoreNotFound(this.comments.deleteEntity(noteId, id));
  }

  async deleteInbox(id: string): Promise<void> {
    await Promise.all([
      ignoreNotFound(this.inbox.deleteEntity('pending', id)),
      ignoreNotFound(this.inbox.deleteEntity('spam', id)),
    ]);
  }

  async listRateRows(before: Date): Promise<{ partitionKey: string; rowKey: string }[]> {
    const rows = await collect(
      this.guards.listEntities<object>({
        queryOptions: {
          filter: odata`PartitionKey ge ${'rate:'} and PartitionKey lt ${'rate;'} and Timestamp lt ${before}`,
          select: ['PartitionKey', 'RowKey'],
        },
      }),
    );
    return rows.map((r) => ({ partitionKey: r.partitionKey ?? '', rowKey: r.rowKey ?? '' }));
  }

  async deleteGuard(partitionKey: string, rowKey: string): Promise<void> {
    await ignoreNotFound(this.guards.deleteEntity(partitionKey, rowKey));
  }
}
