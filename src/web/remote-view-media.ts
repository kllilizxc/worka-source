/** Media capabilities delivered through the bridge must travel with the view's
 * revocable ticket. An opaque iframe cannot use the owner's SameSite cookie. */
export function remoteViewMediaMessage<T>(message: T, source: string, origin: string): T {
  const view = new URL(source, origin);
  if (view.origin !== origin || !/^\/remote\/v1\/view\/[A-Za-z0-9_-]{43}\/index\.html$/.test(view.pathname)) return message;
  const prefix = view.pathname.slice(0, -'index.html'.length) + 'media/';
  const map = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (!value.startsWith('/workbench/media/') && !value.startsWith(origin + '/workbench/media/')) return value;
      const url = new URL(value, origin);
      const match = /^\/workbench\/media\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43})$/.exec(url.pathname);
      return url.origin === origin && match ? prefix + match[1] + url.search + url.hash : value;
    }
    if (Array.isArray(value)) {
      const next = value.map(map);
      return next.some((item, index) => item !== value[index]) ? next : value;
    }
    if (value && typeof value === 'object') {
      const entries = Object.entries(value), next = entries.map(([key, item]) => [key, map(item)] as const);
      return next.some(([, item], index) => item !== entries[index]![1]) ? Object.fromEntries(next) : value;
    }
    return value;
  };
  return map(message) as T;
}
