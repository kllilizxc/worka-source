import type { Stats, symlink } from 'node:fs';
import type * as fs from 'node:fs/promises';
export function ensureRuntimeDirectoryLink(link: string, target: string, type: symlink.Type, options?: {
  fileSystem?: Pick<typeof fs, 'lstat' | 'realpath' | 'rm' | 'symlink'>;
  existing?: Stats;
}): Promise<boolean>;
