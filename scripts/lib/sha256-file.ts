import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** Hash backup files without loading them into a single Buffer. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 64 * 1024 })) hash.update(chunk);
  return hash.digest('hex');
}
