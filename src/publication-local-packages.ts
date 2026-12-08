import { SDK_DEPENDENCIES } from './build-cache';
import { glob, lstat, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { publicationFile } from './note-publication';
import { packageName } from './runtime/prebuilt-dependencies';

const exists = async (path: string) => { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } };
const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

/** Package-manager links/copies are not source. Preserve declared in-tree packages and map
 * their installed compiler inputs back to the author files, under the same sharing checks.
 * Only manifests and declared entrypoints are seeded; the compiler follows their imports.
 */
export async function localPublicationPackages(directory: string, add: (path: string) => Promise<void>) {
  const packages = new Map<string, Record<string, any>>();
  const installed = new Map<string, string>();
  const visit = async (root: string, authored = true) => {
    if (packages.has(root)) return;
    await add(resolve(root, 'package.json'));
    const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
    packages.set(root, manifest);
    if (authored) {
      const entries = strings([manifest.main, manifest.module, manifest.types, manifest.typings, manifest.exports, manifest.imports, manifest.browser, manifest.bin, manifest.style]);
      if (!manifest.main && !manifest.exports) entries.push('index.js', 'index.ts', 'index.mjs', 'index.cjs', 'index.json');
      for (const entry of entries) {
        const target = resolve(root, entry);
        if (entry.includes('*')) {
          if (!publicationFile(relative(directory, target).replaceAll('\\', '/'))) throw new Error(`源码依赖不能发布：${entry}`);
          for await (const path of glob(entry, {cwd: root, exclude: ['**/node_modules/**', '**/.git/**', '**/.sdk/**']}))
            if (!(await lstat(resolve(root, path))).isDirectory()) await add(resolve(root, path));
        } else if (await exists(target) && !(await lstat(target)).isDirectory()) await add(target);
      }
    }
    const workspaces = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages ?? [];
    const patterns = workspaces.map((pattern: string) => `${pattern.replace(/\/$/, '')}/package.json`);
    for (const pattern of patterns) {
      if (pattern.startsWith('!')) continue;
      if (!publicationFile(relative(directory, resolve(root, pattern)).replaceAll('\\', '/'))) throw new Error(`源码依赖不能发布：${pattern}`);
      for await (const path of glob(pattern, { cwd: root, exclude: ['**/node_modules/**', '**/.sdk/**', '**/.git/**', ...patterns.filter((p: string) => p.startsWith('!')).map((p: string) => p.slice(1))] })) {
        const workspace = resolve(root, dirname(path));
        await visit(workspace);
        const name = packages.get(workspace)!.name;
        if (packageName(name)) installed.set(resolve(root, 'node_modules', name), workspace);
      }
    }
    for (const [name, spec] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies })) {
      if (Object.hasOwn(SDK_DEPENDENCIES, name) || typeof spec !== 'string' || !/^(?:file|link):/.test(spec)) continue;
      if (!packageName(name)) throw new Error(`无效本地依赖名称：${name}`);
      const target = resolve(root, spec.slice(spec.indexOf(':') + 1));
      if (!(await lstat(target)).isDirectory()) { await add(target); continue; } // Local package archive.
      await visit(target);
      for (const base of createRequire(resolve(root, 'package.json')).resolve.paths(name) ?? []) {
        const path = resolve(base, name);
        if (await exists(resolve(path, 'package.json'))) {
          if (!relative(directory, path).startsWith('..') && !isAbsolute(relative(directory, path))) installed.set(path, target);
          break;
        }
      }
    }
  };
  if (await exists(resolve(directory, 'package.json'))) await visit(directory, false);
  const locations = [...installed].sort(([left], [right]) => right.length - left.length);
  return (path: string) => {
    for (const [installation, source] of locations) {
      const tail = relative(installation, path);
      if (!isAbsolute(tail) && tail !== '..' && !tail.startsWith('../') && !tail.startsWith('..\\')) return resolve(source, tail);
    }
    return path;
  };
}
