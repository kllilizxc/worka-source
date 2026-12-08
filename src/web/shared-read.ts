/** Share only in-flight reads. Each consumer owns cancellation independently. */
export function createSharedRead<T>(load: (signal: AbortSignal) => Promise<T>) {
  let active: { controller: AbortController; promise: Promise<T>; users: number } | undefined;
  const read = (signal: AbortSignal, afterCurrent = false): Promise<T> => {
    signal.throwIfAborted();
    if (afterCurrent && active) {
      // A forced reread must start after the caller's request, even when a
      // revalidation was already in flight. Other consumers still own that
      // earlier read and cancellation of this waiter must not abort it.
      const previous = active;
      return new Promise<void>((resolve, reject) => {
        let done = false;
        const finish = (error?: unknown) => {
          if (done) return;
          done = true;
          signal.removeEventListener('abort', abort);
          previous.controller.signal.removeEventListener('abort', settled);
          if (error !== undefined) reject(error); else resolve();
        };
        const abort = () => finish(signal.reason);
        const settled = () => finish();
        signal.addEventListener('abort', abort, { once: true });
        previous.controller.signal.addEventListener('abort', settled, { once: true });
        void previous.promise.then(settled, settled);
        if (signal.aborted) abort();
        else if (previous.controller.signal.aborted) settled();
      }).then(() => read(signal));
    }
    if (!active) {
      const controller = new AbortController();
      const entry = { controller, users: 0, promise: Promise.resolve().then(() => { controller.signal.throwIfAborted(); return load(controller.signal); }) };
      active = entry;
      void entry.promise.then(() => { if (active === entry) active = undefined; }, () => { if (active === entry) active = undefined; });
    }
    const entry = active;
    entry.users++;
    return new Promise((resolve, reject) => {
      let done = false;
      const release = () => {
        if (done) return false;
        done = true;
        signal.removeEventListener('abort', abort);
        if (--entry.users === 0) {
          entry.controller.abort();
          if (active === entry) active = undefined;
        }
        return true;
      };
      const abort = () => { if (release()) reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      void entry.promise.then(value => { if (release()) resolve(value); }, error => { if (release()) reject(error); });
    });
  };
  return read;
}
