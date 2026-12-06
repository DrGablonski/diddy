/**
 * Reads link cards through the desktop shell (`link_preview_fetch`, Tauri on macOS and Electron on
 * Linux), see linkEmbeds.ts. Answers are kept for the session so scrolling does not fetch again;
 * a failed fetch is forgotten, so the next time the message shows it is tried again.
 */
import { canInvoke, invoke } from './tauri';
import { LinkMeta, isFetchableLink, parseLinkMeta } from './linkEmbeds';
import { XPost, parseXPost, xPostId } from './xPost';

const MAX_KEPT = 300;
const kept = new Map<string, Promise<LinkMeta | undefined>>();
const posts = new Map<string, Promise<XPost | undefined>>();

/** Whether this app can read pages itself (not in a plain browser). */
export const canFetchLinks = (): boolean => canInvoke();

/** Keeps one result per key for the session; a failed result is forgotten so it is retried. */
const cached = <T>(
  cache: Map<string, Promise<T | undefined>>,
  key: string,
  run: () => Promise<T | undefined>
): Promise<T | undefined> => {
  const known = cache.get(key);
  if (known) return known;
  if (cache.size >= MAX_KEPT) cache.clear();
  const running = run().then((value) => {
    if (value === undefined && cache.get(key) === running) cache.delete(key);
    return value;
  });
  cache.set(key, running);
  return running;
};

export const fetchLinkMeta = (url: string): Promise<LinkMeta | undefined> => {
  if (!canInvoke() || !isFetchableLink(url)) return Promise.resolve(undefined);
  return cached(kept, url, () =>
    invoke<string>('link_preview_fetch', { url })
      .then((html) => parseLinkMeta(html, url))
      .catch(() => undefined)
  );
};

export const fetchXPost = (url: string): Promise<XPost | undefined> => {
  const id = xPostId(url);
  if (!id) return Promise.resolve(undefined);
  // No canInvoke() gate like fetchLinkMeta: FxTwitter is a public CORS API, so the post is read
  // directly from the renderer, also without the desktop shell. Only the post ID is sent.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  return cached(posts, id, () =>
    fetch(`https://api.fxtwitter.com/status/${id}`, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: controller.signal,
    })
      .then(async (response) => (response.ok ? parseXPost(await response.json(), id) : undefined))
      .catch(() => undefined)
      .finally(() => clearTimeout(timeout))
  );
};
