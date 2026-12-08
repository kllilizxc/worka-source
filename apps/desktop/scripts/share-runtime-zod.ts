import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

type PackageLock = { packages: Record<string, { version?: string; integrity?: string }> };

async function fingerprint(directory: string): Promise<string> {
  const hash = createHash('sha256');
  async function visit(path: string, prefix = ''): Promise<void> {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = join(prefix, entry.name), file = join(path, entry.name);
      if (entry.isDirectory()) await visit(file, name);
      else if (entry.isFile()) hash.update(name).update('\0').update(await readFile(file)).update('\0');
      else throw new Error(`Unexpected Zod package entry: ${file}`);
    }
  }
  await visit(directory);
  return hash.digest('hex');
}

/** Node caches modules by real path. npm can nest the same pinned Zod under
 * dozens of host packages when another version wins the root installation.
 * Share byte-identical, dependency-free copies inside the immutable runtime;
 * distinct versions and integrity values keep their original resolution. */
export async function shareRuntimeZod(runtime: string, { platform = process.platform }: { platform?: NodeJS.Platform } = {}): Promise<{ shared: number; versions: number }> {
  runtime = resolve(runtime);
  const lock = JSON.parse(await readFile(join(runtime, 'package-lock.json'), 'utf8')) as PackageLock;
  const groups = new Map<string, string[]>();
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!/(?:^|\/)node_modules\/zod$/.test(path) || !entry.version || !entry.integrity) continue;
    if (path.split('/').some(part => part === '..') || path.startsWith('/')) throw new Error('Invalid runtime dependency path');
    const directory = join(runtime, path);
    // Locks include optional platform packages and file-link snapshots that may not be installed.
    if (!await lstat(directory).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; })) continue;
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    if (manifest.name !== 'zod' || manifest.version !== entry.version || Object.keys(manifest.dependencies ?? {}).length)
      throw new Error(`Runtime Zod does not match its dependency-free lock entry: ${path}`);
    const key = `${entry.version}:${entry.integrity}`;
    groups.set(key, [...(groups.get(key) ?? []), directory]);
  }
  // Verify the complete plan before replacing any package directory.
  const replacements: Array<{ path: string; canonical: string }> = [];
  for (const directories of groups.values()) {
    directories.sort((a, b) => a.length - b.length || a.localeCompare(b));
    const canonical = directories[0]!;
    const distinct = new Map<string, string>();
    for (const directory of directories) distinct.set(await realpath(directory), directory);
    if (distinct.size < 2) continue;
    const expected = await fingerprint(canonical);
    for (const path of directories.slice(1)) {
      if (await realpath(path) === await realpath(canonical)) continue;
      if ((await lstat(path)).isSymbolicLink() || await fingerprint(path) !== expected)
        throw new Error(`Cannot share different runtime Zod contents: ${path}`);
      replacements.push({ path, canonical });
    }
  }
  if (platform === 'win32') {
    const scoped = new Map<string, string[]>();
    for (const directories of groups.values()) {
      for (const directory of directories) {
        const path = relative(runtime, directory).replaceAll('\\', '/');
        const match = /^node_modules\/(@[^/]+)\/[^/]+\/node_modules\/zod$/.exec(path);
        if (match) scoped.set(match[1]!, [...(scoped.get(match[1]!) ?? []), directory]);
      }
    }
    let shared = 0;
    const relocations = new Map<string, { target: string; entry: PackageLock['packages'][string] }>();
    for (const [scope, directories] of scoped) {
      if (directories.length < 2) continue;
      directories.sort((a, b) => a.length - b.length || a.localeCompare(b));
      const canonical = directories[0]!;
      const targetPath = `node_modules/${scope}/node_modules/zod`;
      const target = join(runtime, targetPath);
      if (await lstat(target).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; }))
        throw new Error(`Cannot hoist Zod over an existing scoped dependency: ${targetPath}`);
      await mkdir(dirname(target), { recursive: true });
      await rename(canonical, target);
      relocations.set(relative(runtime, canonical).replaceAll('\\', '/'), {
        target: targetPath,
        entry: lock.packages[relative(runtime, canonical).replaceAll('\\', '/')]!,
      });
      for (const path of directories.slice(1)) {
        await rm(path, { recursive: true });
        relocations.set(relative(runtime, path).replaceAll('\\', '/'), { target: targetPath, entry: lock.packages[relative(runtime, path).replaceAll('\\', '/')]! });
      }
      shared += directories.length - 1;
    }
    if (relocations.size) {
      const updateLock = async (path: string) => {
        const value = JSON.parse(await readFile(path, 'utf8')) as PackageLock;
        for (const [source, { target, entry }] of relocations) {
          delete value.packages[source];
          value.packages[target] ??= entry;
        }
        await writeFile(path, JSON.stringify(value, null, 2) + '\n');
      };
      await updateLock(join(runtime, 'package-lock.json'));
      const hidden = join(runtime, 'node_modules/.package-lock.json');
      if (await lstat(hidden).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; })) await updateLock(hidden);
    }
    return { shared, versions: groups.size };
  }
  for (const { path, canonical } of replacements) {
    await rm(path, { recursive: true });
    await symlink(relative(dirname(path), canonical), path, 'dir');
  }
  return { shared: replacements.length, versions: groups.size };
}
