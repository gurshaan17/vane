import { useSyncExternalStore, type MouseEvent } from 'react';

/**
 * A minimal history router: the path is the state, pushState changes it and
 * subscribers re-render. Enough for a handful of fixed routes.
 */
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('popstate', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('popstate', listener);
  };
}

export function navigate(to: string, options: { replace?: boolean } = {}) {
  if (to === location.pathname + location.search) return;
  if (options.replace) history.replaceState(null, '', to);
  else history.pushState(null, '', to);
  window.scrollTo(0, 0);
  notify();
}

/** The current path and query, re-rendering on navigation. */
export function useLocation() {
  const path = useSyncExternalStore(subscribe, () => location.pathname);
  const search = useSyncExternalStore(subscribe, () => location.search);
  return { path, search };
}

/**
 * Follow a link client-side, unless the user asked for a new tab or window
 * (modifier keys, middle click) or the link leaves the app.
 */
export function followLink(event: MouseEvent<HTMLAnchorElement>, to: string) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !isInternal(to)
  )
    return;
  event.preventDefault();
  navigate(to);
}

/** Same-origin paths only: never `//host` or `scheme:` URLs. */
export function isInternal(to: string) {
  return to.startsWith('/') && !to.startsWith('//') && !to.startsWith('/\\');
}

/**
 * Where to go after signing in: the `next` parameter if it is a path inside
 * this app, otherwise the fallback. Prevents open redirects.
 */
export function nextPath(search: string, fallback: string) {
  const next = new URLSearchParams(search).get('next');
  return next && isInternal(next) && next.startsWith('/app') ? next : fallback;
}
