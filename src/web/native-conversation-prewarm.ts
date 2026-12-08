// null means the entry and its assets completed; a signal owns an in-flight attempt.
const warmups = new Map<string, AbortSignal | null>();

export function extractNativePrewarmAssets(html: string, baseUrl: string): string[] {
  const found = new Set<string>();
  const baseOrigin = new URL(baseUrl).origin;
  const attrPattern = /\b(?:src|href)=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(html)) !== null) {
    const raw = match[1]!.replaceAll('&amp;', '&');
    let resolved: URL;
    try {
      resolved = new URL(raw, baseUrl);
    } catch {
      continue;
    }
    if (resolved.origin !== baseOrigin) continue;
    const pathAndQuery = resolved.pathname + resolved.search;
    if (
      /^\/worka-native-dsh\/[a-f0-9]{20}\/assets\/[^?]+\.(?:js|css)$/.test(pathAndQuery)
      || /^\/worka-native-batches\/required\.js\?rev=[a-f0-9]{12,64}$/.test(pathAndQuery)
      || /^\/plugins\/\?\?.+&rev=[a-f0-9]{12,64}$/.test(pathAndQuery)
    ) {
      found.add(resolved.href);
      if (found.size >= 8) break;
    }
  }
  return [...found];
}

/**
 * Low-priority HTTP cache warm for remote conversation static bundles after
 * initial desktop note startup settles, without mounting an iframe or WebSocket.
 */
export async function prewarmNativeConversationAssets(
  nativeUrl: string,
  signal: AbortSignal,
  fetcher: (url: string, options: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  if (signal.aborted) return;
  const entryHref = new URL(nativeUrl, location.href).href;
  const previous = warmups.get(entryHref);
  if (previous === null || (previous && !previous.aborted)) return;
  warmups.set(entryHref, signal);
  try {
    const doc = await fetcher(entryHref, { credentials: 'same-origin', priority: 'low', signal });
    if (!doc.ok) return;
    const html = await doc.text();
    signal.throwIfAborted();
    const assets = extractNativePrewarmAssets(html, entryHref);
    const results = await Promise.allSettled(assets.map(async url => {
      const res = await fetcher(url, { credentials: 'same-origin', priority: 'low', signal });
      if (!res.ok) return false;
      await res.arrayBuffer();
      return true;
    }));
    if (assets.length && results.every(result => result.status === 'fulfilled' && result.value) && !signal.aborted) {
      warmups.set(entryHref, null);
    }
  } catch {
    // Prewarm is best effort; opening the conversation always loads its own assets.
  } finally {
    // An online transition may already have replaced this aborted attempt.
    if (warmups.get(entryHref) === signal) warmups.delete(entryHref);
  }
}
