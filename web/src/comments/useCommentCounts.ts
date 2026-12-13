import { useCallback, useEffect, useState } from 'react';
import type { ModerationCounts } from '@shared/comments';
import { api } from '../api';

const POLL_MS = 60_000;

/**
 * Pending and spam counts for the top navigation badge: on load, every 60 s, and when the window
 * regains focus. Undefined until known, and while comments aren't set up or the request fails.
 */
export function useCommentCounts(): { counts: ModerationCounts | undefined; refresh(): void } {
  const [counts, setCounts] = useState<ModerationCounts>();
  const refresh = useCallback(() => {
    api.commentCounts().then(setCounts, () => setCounts(undefined));
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, POLL_MS);
    addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      removeEventListener('focus', refresh);
    };
  }, [refresh]);

  return { counts, refresh };
}
