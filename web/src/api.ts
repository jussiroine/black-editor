import { CSRF_HEADER, CSRF_VALUE } from '@shared/api';
import type {
  ApiErrorBody,
  DeployStatus,
  Draft,
  DraftSaveRequest,
  DraftSaveResponse,
  DraftSummary,
  ImageListResponse,
  Me,
  NoteFileResponse,
  NotesIndexResponse,
  PublicConfig,
  PublishRequest,
  PublishResult,
  TopicInfo,
  UploadedImage,
  UploadedFile,
  FileListResponse,
} from '@shared/types';
import type {
  BlockEntry,
  CommentRef,
  CommentStatus,
  ModerationComment,
  ModerationCounts,
  ModerationList,
} from '@shared/comments';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    /** The parsed JSON error body, when there was one (e.g. a PublishConflict). */
    public body?: unknown,
  ) {
    super(message);
  }
}

export const isNotFound = (e: unknown) => e instanceof ApiError && e.status === 404;
/** No response at all (offline, server down, proxy error page). */
export const isNetworkError = (e: unknown) => !(e instanceof ApiError) || e.status === 0 || e.status >= 502;

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set(CSRF_HEADER, CSRF_VALUE);
  headers.set('Accept', 'application/json');
  const res = await fetch(path, { ...init, headers, credentials: 'same-origin' });
  if (!res.ok) {
    let body: Partial<ApiErrorBody> = {};
    try {
      body = (await res.json()) as ApiErrorBody;
    } catch {
      // not JSON (e.g. an Easy Auth or proxy page)
    }
    throw new ApiError(res.status, body.error ?? 'http', body.message ?? `HTTP ${res.status}`, body);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const json = (method: string, body: unknown, extra: RequestInit = {}): RequestInit => ({
  ...extra,
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const enc = encodeURIComponent;

export const api = {
  me: () => request<Me>('/api/me'),
  config: () => request<PublicConfig>('/api/config'),
  topics: () => request<TopicInfo[]>('/api/topics'),
  notes: () => request<NotesIndexResponse>('/api/notes'),
  note: (id: string) => request<NoteFileResponse>(`/api/notes/${enc(id)}`),

  drafts: () => request<DraftSummary[]>('/api/drafts'),
  draft: (id: string) => request<Draft>(`/api/drafts/${enc(id)}`),
  /** keepalive lets a save started while the page is being hidden or closed finish. */
  saveDraft: (id: string, body: DraftSaveRequest, keepalive = false) =>
    request<DraftSaveResponse>(`/api/drafts/${enc(id)}`, json('PUT', body, { keepalive })),
  deleteDraft: (id: string) => request<void>(`/api/drafts/${enc(id)}`, { method: 'DELETE' }),

  /** Upload one image; `date` (YYYY-MM-DD) picks the img/<yyyy>/<mm>/ folder. */
  uploadImage: (file: File, date?: string) => {
    const form = new FormData();
    form.set('file', file);
    if (date) form.set('date', date);
    return request<UploadedImage>('/api/images', { method: 'POST', body: form });
  },
  images: (prefix: string) => request<ImageListResponse>(`/api/images?prefix=${enc(prefix)}`),

  /** Upload one file attachment; `date` (YYYY-MM-DD) picks the img/files/<yyyy>/<mm>/ folder. */
  uploadFile: (file: File, date?: string) => {
    const form = new FormData();
    form.set('file', file);
    if (date) form.set('date', date);
    return request<UploadedFile>('/api/files', { method: 'POST', body: form });
  },
  files: (prefix: string) => request<FileListResponse>(`/api/files?prefix=${enc(prefix)}`),

  publish: (body: PublishRequest) => request<PublishResult>('/api/publish', json('POST', body)),
  deploy: (correlation: string) => request<DeployStatus>(`/api/deploys/${enc(correlation)}`),

  /** Comment moderation (shared/comments.ts). 503 comments-not-configured until COMMENTS_TABLES_URL is set. */
  comments: (status: CommentStatus, cursor?: string) =>
    request<ModerationList>(`/api/comments?status=${status}${cursor ? `&cursor=${enc(cursor)}` : ''}`),
  commentCounts: () => request<ModerationCounts>('/api/comments/counts'),
  setCommentStatus: (ref: CommentRef, status: CommentStatus) =>
    request<ModerationComment>(`/api/comments/${enc(ref.noteId)}/${enc(ref.id)}/status`, json('POST', { status })),
  bulkCommentStatus: (items: CommentRef[], status: CommentStatus) =>
    request<{ updated: number }>('/api/comments/bulk', json('POST', { items, status })),
  replyToComment: (ref: CommentRef, body: string) =>
    request<ModerationComment>(`/api/comments/${enc(ref.noteId)}/${enc(ref.id)}/reply`, json('POST', { body })),
  deleteComment: (ref: CommentRef) => request<void>(`/api/comments/${enc(ref.noteId)}/${enc(ref.id)}`, { method: 'DELETE' }),
  blocks: () => request<BlockEntry[]>('/api/comments/blocks'),
  blockFrom: (kind: 'ip' | 'email', from: CommentRef) => request<BlockEntry>('/api/comments/blocks', json('POST', { kind, from })),
  blockWord: (value: string) => request<BlockEntry>('/api/comments/blocks', json('POST', { kind: 'word', value })),
  unblock: (key: string) => request<void>(`/api/comments/blocks/${enc(key)}`, { method: 'DELETE' }),
};
