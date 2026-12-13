import { useEffect, useState } from 'react';

/**
 * Minimal client routing:
 *   /                  notes browser
 *   /notes/<id>        edit an existing note (its draft, if there is one)
 *   /new               start a new note (creates draft new-<random>, then /drafts/<id>)
 *   /drafts/<draftId>  edit a draft; new notes live here until their first site publish
 *   /comments          comment moderation (?tab=spam|approved|rejected|blocked; the ntfy push links here)
 */
export type Route =
  | { name: 'browser' }
  | { name: 'note'; id: string }
  | { name: 'new' }
  | { name: 'draft'; id: string }
  | { name: 'comments' };

export function parseRoute(pathname: string): Route {
  const m = /^\/(notes|drafts)\/([^/]+)\/?$/.exec(pathname);
  if (m?.[2]) {
    let id = m[2];
    try {
      id = decodeURIComponent(id);
    } catch {
      // keep it raw
    }
    return m[1] === 'notes' ? { name: 'note', id } : { name: 'draft', id };
  }
  if (/^\/new\/?$/.test(pathname)) return { name: 'new' };
  if (/^\/comments\/?$/.test(pathname)) return { name: 'comments' };
  return { name: 'browser' };
}

export const notePath = (id: string) => `/notes/${encodeURIComponent(id)}`;
export const draftPath = (id: string) => `/drafts/${encodeURIComponent(id)}`;

export function navigate(path: string, { replace = false }: { replace?: boolean } = {}): void {
  if (path === location.pathname + location.search) return;
  if (replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
  dispatchEvent(new PopStateEvent('popstate'));
}

/** Click handler for in-app links that still lets Cmd/Ctrl/Shift-click open a new tab. */
export function linkTo(path: string) {
  return (e: React.MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(path);
  };
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  useEffect(() => {
    const on = () =>
      setRoute((cur) => {
        const next = parseRoute(location.pathname);
        return JSON.stringify(next) === JSON.stringify(cur) ? cur : next;
      });
    addEventListener('popstate', on);
    // A child may have navigated in its own effect, which runs before this one subscribes.
    on();
    return () => removeEventListener('popstate', on);
  }, []);
  return route;
}
