import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Bun must use a directory permitted by the subprocess workspace-write policy. */
export async function buildTemp(root: string): Promise<string> {
  const directory = resolve(root, '.build', 'tmp');
  await mkdir(directory, { recursive: true });
  return directory;
}
