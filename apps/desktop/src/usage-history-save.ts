import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { Writable } from 'node:stream';

/** The caller supplies a path from the native save dialog and an authenticated local HTTP response. */
export async function saveUsageArchive(path: string, response: Response, signal: AbortSignal) {
  if (!response.ok || !response.body || response.headers.get('content-type') !== 'application/gzip') {
    await response.body?.cancel();
    throw new Error('Usage history download failed');
  }
  const partial = path + '.' + randomUUID() + '.partial';
  const file = await open(partial, 'wx', 0o600);
  try {
    await response.body.pipeTo(Writable.toWeb(file.createWriteStream()), { signal });
    signal.throwIfAborted();
    await rename(partial, path);
  } finally {
    await file.close();
    await rm(partial, { force: true });
  }
}
