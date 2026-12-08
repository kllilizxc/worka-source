import { directoryLinkType } from './platform';
import { lstat, readlink, readdir, symlink, unlink } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';

/** The stopped host lends runtime links to the profile. pnpm must not chmod
 * their executables inside the immutable App while installing user plugins. */
export async function withDetachedRuntimeLinks<T>(profile: string, runtime: string, operation: () => Promise<T>): Promise<T> {
  const modules = resolve(profile, 'node_modules');
  const saved: { path: string; target: string }[] = [];
  const entries = await readdir(modules, { withFileTypes: true });
  const paths = (await Promise.all(entries.map(async entry => entry.name.startsWith('@') && entry.isDirectory()
    ? (await readdir(resolve(modules, entry.name))).map(name => resolve(modules, entry.name, name))
    : [resolve(modules, entry.name)]))).flat();
  try {
    for (const path of paths) {
      if (!(await lstat(path)).isSymbolicLink()) continue;
      const target = await readlink(path);
      const inside = relative(runtime, resolve(dirname(path), target));
      if (inside === '..' || inside.startsWith(`..${sep}`) || inside.startsWith(sep)) continue;
      await unlink(path);
      saved.push({ path, target });
    }
    return await operation();
  } finally {
    for (const { path, target } of saved) await symlink(target, path, directoryLinkType);
  }
}
