/**
 * Autosave for one draft: debounced PUT 2 s after the last change, immediate on flush()
 * (blur, tab hidden, leaving the page), one request at a time, local copy on every change.
 */
import type { DraftSaveRequest, DraftSaveResponse } from '@shared/types';
import { markSynced, writeLocal } from './localDrafts';

export type SaveState =
  | { kind: 'clean'; at?: string }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  | { kind: 'saved'; at: string }
  | { kind: 'offline' }
  | { kind: 'error'; message: string };

export interface SaverDeps {
  save(id: string, req: DraftSaveRequest, keepalive: boolean): Promise<DraftSaveResponse>;
  isNetworkError(e: unknown): boolean;
  onState(state: SaveState): void;
  /** Debounce in ms (2000). */
  delay?: number;
  /** Retry after a failure, in ms (15000). */
  retry?: number;
}

export class DraftSaver {
  private pending: DraftSaveRequest | undefined;
  private inflight: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  state: SaveState;

  constructor(
    readonly id: string,
    private deps: SaverDeps,
    initial: SaveState = { kind: 'clean' },
  ) {
    this.state = initial;
  }

  /** The draft changed: keep it locally now, send it after the debounce. */
  change(req: DraftSaveRequest): void {
    this.pending = req;
    writeLocal({ ...req, id: this.id, savedAt: new Date().toISOString(), synced: false });
    if (!this.inflight) this.set({ kind: 'dirty' });
    this.schedule(this.deps.delay ?? 2000);
  }

  /** True while something is not on the server yet. */
  get unsaved(): boolean {
    return this.pending !== undefined || this.inflight !== undefined;
  }

  /** Save now (blur, visibility change, before publishing). Resolves when the server has the latest text. */
  async flush(keepalive = false): Promise<void> {
    this.clearTimer();
    while (this.inflight) await this.inflight;
    const req = this.pending;
    if (!req) return;
    this.pending = undefined;
    this.set({ kind: 'saving' });
    this.inflight = this.deps
      .save(this.id, req, keepalive)
      .then(
        (res) => {
          markSynced(this.id, req.text);
          if (!this.pending) this.set({ kind: 'saved', at: res.updatedAt });
        },
        (e: unknown) => {
          this.pending ??= req; // keep it for the retry, unless a newer change already replaced it
          this.set(this.deps.isNetworkError(e) ? { kind: 'offline' } : { kind: 'error', message: e instanceof Error ? e.message : String(e) });
          this.schedule(this.deps.retry ?? 15000);
        },
      )
      .finally(() => {
        this.inflight = undefined;
      });
    await this.inflight;
    if (this.pending && this.state.kind !== 'offline' && this.state.kind !== 'error') this.schedule(this.deps.delay ?? 2000);
  }

  /** (Re)attach after dispose(): React StrictMode unmounts and remounts effects. */
  attach(): void {
    this.disposed = false;
    if (this.pending && !this.inflight) this.schedule(this.deps.delay ?? 2000);
  }

  /** Leaving: send what is left (keepalive), stop timers. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    if (this.pending) void this.flush(true).catch(() => undefined);
  }

  private schedule(ms: number) {
    if (this.disposed) return;
    this.clearTimer();
    this.timer = setTimeout(() => void this.flush(), ms);
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private set(state: SaveState) {
    if (JSON.stringify(state) === JSON.stringify(this.state)) return; // no re-render per keystroke
    this.state = state;
    this.deps.onState(state);
  }
}
