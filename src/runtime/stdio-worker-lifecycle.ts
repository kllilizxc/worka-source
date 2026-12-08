import type { ProcessReadable } from './types';

export function onReadableDisconnect(readable: ProcessReadable, callback: () => void): () => void {
  const stream = readable as {
    on?(event: string, listener: () => void): unknown;
    off?(event: string, listener: () => void): unknown;
    removeListener?(event: string, listener: () => void): unknown;
  };
  if (!stream.on) return () => {};
  let fired = false;
  const trigger = () => {
    if (fired) return;
    fired = true;
    callback();
  };
  for (const event of ['end', 'close', 'error']) stream.on(event, trigger);
  return () => {
    for (const event of ['end', 'close', 'error']) {
      if (stream.off) stream.off(event, trigger);
      else stream.removeListener?.(event, trigger);
    }
  };
}

/**
 * When a detached POSIX worker is its own process-group leader (PGID === PID),
 * signal any remaining descendants before exiting; non-leader processes safely
 * ignore ESRCH and never signal their parent's group.
 */
export function terminateOwnProcessGroup(): void {
  const proc = (globalThis as { process?: NodeJS.Process }).process;
  if (!proc || proc.platform === 'win32') return;
  proc.once('SIGTERM', () => {});
  try { proc.kill(-proc.pid, 'SIGTERM'); } catch {}
}

/**
 * Bind a standalone CLI stdio worker's lifetime to its parent stdin pipe: run
 * bounded cleanup on EOF/close, reap its detached process group, and exit.
 */
export function bindStdioWorkerProcess(
  stdin: ProcessReadable,
  cleanup: () => void | Promise<unknown>,
  timeoutMs = 3_000,
): () => void {
  const proc = (globalThis as { process?: NodeJS.Process }).process;
  if (!proc) return () => {};
  return onReadableDisconnect(stdin, () => {
    const finish = () => {
      terminateOwnProcessGroup();
      proc.exit(0);
    };
    const forceTimer = setTimeout(finish, timeoutMs);
    forceTimer.unref?.();
    void Promise.resolve().then(cleanup).catch(() => {}).finally(() => {
      clearTimeout(forceTimer);
      finish();
    });
  });
}
