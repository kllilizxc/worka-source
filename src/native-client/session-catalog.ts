type CatalogSnapshot = { phase?: 'pending' | 'ready'; state?: 'idle' | 'loading' | 'error'; error?: unknown };
type Catalog = { getSnapshot(): CatalogSnapshot; subscribe(listener: () => void): () => void };
const catalogFailure = (value: CatalogSnapshot) => value.error ?? new Error('对话列表读取失败');

/** A refresh can be superseded by connection startup before the public list is ready. */
export function waitForSessionCatalog(catalog: Catalog, signal: AbortSignal, timeout = 10_000): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const initial = catalog.getSnapshot();
  if (initial.phase !== 'pending') return Promise.resolve();
  if (initial.state === 'error') return Promise.reject(catalogFailure(initial));
  return new Promise((resolve, reject) => {
    let stop = () => {};
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      stop(); clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (error !== undefined) reject(error); else resolve();
    };
    const abort = () => finish(signal.reason ?? new Error('已取消打开对话'));
    const timer = setTimeout(() => finish(new DOMException('等待对话列表超时', 'TimeoutError')), timeout);
    const check = () => {
      if (signal.aborted) { abort(); return; }
      const current = catalog.getSnapshot();
      if (current.phase !== 'pending') finish();
      else if (current.state === 'error') finish(catalogFailure(current));
    };
    stop = catalog.subscribe(check);
    if (settled) { stop(); return; }
    signal.addEventListener('abort', abort, { once: true });
    check();
  });
}
