import { useEffect, useMemo, useState } from 'react';
import { api, isNetworkError } from '../api';
import { DraftSaver, type SaveState } from './saver';

/** One DraftSaver per draft id, wired to blur, visibility, online and unload. */
export function useSaver(id: string, initial: SaveState): { saver: DraftSaver; state: SaveState } {
  const [state, setState] = useState<SaveState>(initial);
  const saver = useMemo(
    () => new DraftSaver(id, { save: api.saveDraft, isNetworkError, onState: setState }, initial),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );

  useEffect(() => {
    saver.attach();
    const flush = () => void saver.flush();
    const hidden = () => {
      if (document.visibilityState === 'hidden') void saver.flush(true);
    };
    const unload = (e: BeforeUnloadEvent) => {
      if (!saver.unsaved) return;
      void saver.flush(true);
      e.preventDefault();
    };
    addEventListener('blur', flush);
    addEventListener('online', flush);
    addEventListener('beforeunload', unload);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      removeEventListener('blur', flush);
      removeEventListener('online', flush);
      removeEventListener('beforeunload', unload);
      document.removeEventListener('visibilitychange', hidden);
      saver.dispose();
    };
  }, [saver]);

  return { saver, state };
}
