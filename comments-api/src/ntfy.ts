/**
 * Push to the owner's phone through ntfy when a comment lands in the Inbox. ntfy.sh is a third party, so
 * the message carries the commenter's chosen name and the note title only: no email, no comment text.
 */
import type { FetchLike } from './notes';

export const NTFY_TITLE = 'New comment awaiting approval';
export const NTFY_CLICK = 'https://editor.jussiroine.com/comments';
const TIMEOUT_MS = 4_000;

export interface NtfyOptions {
  topicUrl: string;
  token?: string;
  fetchImpl?: FetchLike;
}

export function ntfyMessage(name: string, noteTitle: string): string {
  return `${name} on “${noteTitle}”`;
}

export type Notifier = (name: string, noteTitle: string) => Promise<void>;

/** Throws on a failed push; the caller logs it and carries on. */
export function createNtfyNotifier(options: NtfyOptions): Notifier {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (name, noteTitle) => {
    const headers: Record<string, string> = {
      Title: NTFY_TITLE,
      Click: NTFY_CLICK,
      Tags: 'speech_balloon',
      'Content-Type': 'text/plain; charset=utf-8',
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    const res = await fetchImpl(options.topicUrl, {
      method: 'POST',
      headers,
      body: ntfyMessage(name, noteTitle),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`ntfy responded ${res.status}`);
  };
}
