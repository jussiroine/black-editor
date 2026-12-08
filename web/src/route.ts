import { useEffect, useState } from 'react';

/** Minimal client routing: "/" is the browser, "/notes/<id>" a note. */
export type Route = { name: 'browser' } | { name: 'note'; id: string };

export function parseRoute(pathname: string): Route {
  const m = /^\/notes\/([^/]+)\/?$/.exec(pathname);
  return m?.[1] ? { name: 'note', id: decodeURIComponent(m[1]) } : { name: 'browser' };
}

export function navigate(path: string): void {
  if (path === location.pathname) return;
  history.pushState(null, '', path);
  dispatchEvent(new PopStateEvent('popstate'));
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.pathname));
  useEffect(() => {
    const on = () => setRoute(parseRoute(location.pathname));
    addEventListener('popstate', on);
    return () => removeEventListener('popstate', on);
  }, []);
  return route;
}
