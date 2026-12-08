import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DraftSaveRequest } from '@shared/types';
import { DraftSaver, type SaveState } from './saver';

const req = (text: string): DraftSaveRequest => ({ path: 'src/content/blog/a.md', baseSha: null, text, title: 'A' });

function setup(save = vi.fn(async (_id: string, _r: DraftSaveRequest) => ({ updatedAt: '2026-12-08T12:03:00Z' }))) {
  const states: SaveState[] = [];
  const saver = new DraftSaver('a', { save, isNetworkError: (e) => e instanceof TypeError, onState: (s) => states.push(s) });
  return { saver, save, states };
}

describe('DraftSaver', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces changes and sends only the latest text', async () => {
    const { saver, save, states } = setup();
    saver.change(req('a'));
    saver.change(req('ab'));
    await vi.advanceTimersByTimeAsync(1900);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![1].text).toBe('ab');
    expect(states.at(-1)).toEqual({ kind: 'saved', at: '2026-12-08T12:03:00Z' });
    expect(saver.unsaved).toBe(false);
  });

  it('flushes at once, and emits one state per transition', async () => {
    const { saver, save, states } = setup();
    saver.change(req('a'));
    saver.change(req('ab'));
    await saver.flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(states.map((s) => s.kind)).toEqual(['dirty', 'saving', 'saved']);
  });

  it('goes offline on a network error, keeps the change and retries', async () => {
    let fail = true;
    const save = vi.fn(async () => {
      if (fail) throw new TypeError('Failed to fetch');
      return { updatedAt: 'later' };
    });
    const { saver, states } = setup(save);
    saver.change(req('a'));
    await saver.flush();
    expect(states.at(-1)).toEqual({ kind: 'offline' });
    expect(saver.unsaved).toBe(true);
    fail = false;
    await vi.advanceTimersByTimeAsync(15000);
    expect(states.at(-1)).toEqual({ kind: 'saved', at: 'later' });
  });

  it('saves a change made during a save afterwards', async () => {
    let resolve!: () => void;
    const save = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => (resolve = () => r({ updatedAt: '1' }))))
      .mockResolvedValue({ updatedAt: '2' });
    const { saver } = setup(save);
    saver.change(req('a'));
    const first = saver.flush();
    saver.change(req('ab'));
    resolve();
    await first;
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![1].text).toBe('ab');
  });

  it('sends what is left with keepalive when disposed, and survives a StrictMode re-attach', async () => {
    const { saver, save } = setup();
    saver.change(req('a'));
    saver.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledWith('a', req('a'), true);
    saver.attach();
    saver.change(req('b'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(2);
  });
});
