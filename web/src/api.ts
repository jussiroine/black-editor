import { CSRF_HEADER, CSRF_VALUE } from '@shared/api';
import type {
  ApiErrorBody,
  Me,
  NoteFileResponse,
  NotesIndexResponse,
  PublicConfig,
  TopicInfo,
} from '@shared/types';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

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
    throw new ApiError(res.status, body.error ?? 'http', body.message ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const api = {
  me: () => request<Me>('/api/me'),
  config: () => request<PublicConfig>('/api/config'),
  topics: () => request<TopicInfo[]>('/api/topics'),
  notes: () => request<NotesIndexResponse>('/api/notes'),
  note: (id: string) => request<NoteFileResponse>(`/api/notes/${encodeURIComponent(id)}`),
};
