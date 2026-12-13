/**
 * The notes that take comments, from the site's /comments.json on every origin in COMMENTS_SITE_URLS
 * (prod and dev), unioned by id. Cached in memory for 10 minutes; a result with a failed origin is
 * cached for one minute only, and if every origin fails the last good list is used.
 */
import { COMMENTS_OPEN_DAYS, NOTE_ID_RE, type CommentableNotes } from '../../shared/comments';

export type NoteInfo = CommentableNotes['notes'][number];

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class NotesUnavailableError extends Error {
  constructor() {
    super('No site origin served /comments.json');
    this.name = 'NotesUnavailableError';
  }
}

export const NOTES_TTL_MS = 10 * 60_000;
export const NOTES_PARTIAL_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const DAY_MS = 86_400_000;

function parseNotes(json: unknown): NoteInfo[] {
  if (typeof json !== 'object' || json === null) throw new Error('not an object');
  const notes = (json as Partial<CommentableNotes>).notes;
  if (!Array.isArray(notes)) throw new Error('no notes array');
  const out: NoteInfo[] = [];
  for (const n of notes as unknown[]) {
    if (typeof n !== 'object' || n === null) continue;
    const { id, title, path, date } = n as Record<string, unknown>;
    if (typeof id !== 'string' || !NOTE_ID_RE.test(id)) continue;
    if (typeof date !== 'string' || Number.isNaN(Date.parse(date))) continue;
    out.push({
      id,
      title: typeof title === 'string' ? title.slice(0, 300) : id,
      path: typeof path === 'string' && path.startsWith('/') ? path.slice(0, 300) : '',
      date,
    });
  }
  return out;
}

/** True while a note with this date takes comments: always when openDays is 0, else for openDays from its date. */
export function isOpen(note: Pick<NoteInfo, 'date'>, now: Date, openDays: number = COMMENTS_OPEN_DAYS): boolean {
  const date = Date.parse(note.date);
  if (Number.isNaN(date)) return false;
  if (openDays <= 0) return true;
  return now.getTime() - date <= openDays * DAY_MS;
}

export class NotesSource {
  private cache: { notes: Map<string, NoteInfo>; expires: number; loadedAt: number } | undefined;
  private lastGood: Map<string, NoteInfo> | undefined;
  private inflight: Promise<Map<string, NoteInfo>> | undefined;

  constructor(
    private readonly siteUrls: readonly string[],
    private readonly fetchImpl: FetchLike = fetch,
    private readonly clock: () => number = Date.now,
    private readonly onOriginError: (origin: string, error: unknown) => void = () => {},
  ) {}

  /**
   * The note, or undefined when no origin lists it. Throws NotesUnavailableError when nothing is known.
   * A miss reloads the list if it is more than a minute old, so a note published a moment ago can take
   * comments without waiting out the full cache.
   */
  async get(noteId: string): Promise<NoteInfo | undefined> {
    const note = (await this.all()).get(noteId);
    if (note || !this.cache || this.clock() - this.cache.loadedAt < NOTES_PARTIAL_TTL_MS) return note;
    return (await this.all(true)).get(noteId);
  }

  async all(force = false): Promise<Map<string, NoteInfo>> {
    if (!force && this.cache && this.cache.expires > this.clock()) return this.cache.notes;
    this.inflight ??= this.load().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async load(): Promise<Map<string, NoteInfo>> {
    const results = await Promise.allSettled(this.siteUrls.map((origin) => this.fetchOrigin(origin)));
    const merged = new Map<string, NoteInfo>();
    let failed = 0;
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        failed++;
        this.onOriginError(this.siteUrls[i] ?? '', result.reason);
        return;
      }
      // Earlier origins win (prod before dev).
      for (const note of result.value) if (!merged.has(note.id)) merged.set(note.id, note);
    });

    if (failed === results.length) {
      if (this.lastGood) {
        this.cache = { notes: this.lastGood, expires: this.clock() + NOTES_PARTIAL_TTL_MS, loadedAt: this.clock() };
        return this.lastGood;
      }
      throw new NotesUnavailableError();
    }
    this.lastGood = merged;
    this.cache = {
      notes: merged,
      expires: this.clock() + (failed ? NOTES_PARTIAL_TTL_MS : NOTES_TTL_MS),
      loadedAt: this.clock(),
    };
    return merged;
  }

  private async fetchOrigin(origin: string): Promise<NoteInfo[]> {
    const res = await this.fetchImpl(`${origin}/comments.json`, {
      headers: { accept: 'application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseNotes(await res.json());
  }
}
