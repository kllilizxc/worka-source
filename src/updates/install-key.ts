import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Resolve the profile dependency key for a package, including npm aliases. */
export async function installedPackageKey(profilePath: string, packageName: string, packageRoot: string, dependencies: Record<string, unknown> = {}) {
  const expected = await realpath(packageRoot);
  const candidates = new Set([packageName, ...Object.keys(dependencies)]);
  const matches: string[] = [];
  for (const name of candidates) {
    try {
      if (await realpath(resolve(profilePath, 'node_modules', name)) === expected) matches.push(name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  if (matches.length !== 1) throw new Error(`无法唯一识别 ${packageName} 在目标 profile 中的安装条目`);
  return matches[0]!;
}
