const postHosts = new Set(['x.com', 'twitter.com', 'fxtwitter.com', 'fixupx.com']);
const postId = /^[0-9]{1,20}$/;

export const xPostId = (link: string): string | undefined => {
  try {
    const url = new URL(link);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port ||
      !postHosts.has(url.hostname.replace(/^(www|mobile)\./, ''))
    )
      return undefined;
    return url.pathname.match(
      /^\/(?:[A-Za-z0-9_]+|i\/web)\/status\/([0-9]{1,20})(?:\/(?:photo|video)\/[0-9]+)?\/?$/
    )?.[1];
  } catch {
    return undefined;
  }
};

export type XPostMedia =
  | { type: 'photo'; url: string; alt?: string }
  | { type: 'video'; url: string; poster?: string };

export type XPostContent = {
  id: string;
  author: string;
  handle: string;
  text: string;
  media: XPostMedia[];
};

export type XPost = XPostContent & { quote?: XPostContent };

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const string = (value: unknown, limit: number): string =>
  typeof value === 'string' ? value.trim().slice(0, limit) : '';

const mediaUrl = (value: unknown, host: string): string | undefined => {
  if (typeof value !== 'string' || value.length > 4096) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.host === host && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
};

const parseMedia = (value: unknown): XPostMedia[] => {
  const media = object(value);
  if (!media) return [];
  const entries = Array.isArray(media.all)
    ? media.all
    : [
        ...(Array.isArray(media.photos) ? media.photos : []),
        ...(Array.isArray(media.videos) ? media.videos : []),
      ];
  return entries.slice(0, 4).flatMap<XPostMedia>((entry: unknown) => {
    const item = object(entry);
    if (item?.type === 'photo') {
      const url = mediaUrl(item.url, 'pbs.twimg.com');
      return url ? [{ type: 'photo', url, alt: string(item.altText, 1000) }] : [];
    }
    if (item?.type === 'video' || item?.type === 'gif') {
      const url = mediaUrl(item.url, 'video.twimg.com');
      return url
        ? [{ type: 'video', url, poster: mediaUrl(item.thumbnail_url, 'pbs.twimg.com') }]
        : [];
    }
    return [];
  });
};

const parseContent = (tweet: Record<string, unknown>): XPostContent | undefined => {
  const id = typeof tweet.id === 'string' ? tweet.id : '';
  const author = object(tweet.author);
  const handle = typeof author?.screen_name === 'string' ? author.screen_name : '';
  if (!postId.test(id) || !/^[A-Za-z0-9_]{1,50}$/.test(handle)) return undefined;
  return {
    id,
    handle,
    author: string(author?.name, 100) || handle,
    text: string(tweet.text, 25000),
    media: parseMedia(tweet.media),
  };
};

export const parseXPost = (value: unknown, requestedId: string): XPost | undefined => {
  const response = object(value);
  const tweet = object(response?.tweet);
  if (response?.code !== 200 || !tweet || tweet.id !== requestedId) return undefined;
  const post = parseContent(tweet);
  if (!post) return undefined;
  const quoted = object(tweet.quote);
  const quote = quoted && parseContent(quoted);
  return post.text || post.media.length || quote ? { ...post, quote } : undefined;
};
