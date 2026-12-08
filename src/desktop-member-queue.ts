/** Limit expensive member work while preserving order and draining started tasks on cancellation. */
export async function mapDesktopMembers<T,R>(items:readonly T[], signal:AbortSignal, work:(item:T,signal:AbortSignal)=>Promise<R>):Promise<R[]> {
  const failure = new AbortController();
  const shared = AbortSignal.any([signal, failure.signal]);
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({length:Math.min(3,items.length)}, async () => {
    while (!shared.aborted) {
      const index = next++;
      if (index >= items.length) return;
      try { results[index] = await work(items[index]!,shared); }
      catch (error) { if (!failure.signal.aborted) failure.abort(error); }
    }
  }));
  shared.throwIfAborted();
  return results;
}
