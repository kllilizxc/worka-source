/**
 * Internal builds may replace bundled packages with private sources (for example a
 * company fork of a model backend). The sources come from the builder's local release
 * config through WORKA_RUNTIME_PACKAGES, never from this repository.
 */
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';

const tar = promisify(execFile);

export type RuntimePackages = Record<string, string>;

export function addRuntimeExtensions<T extends { dependencies: Record<string, string> }>(manifest: T, extensions: RuntimePackages): Omit<T, 'dependencies'> & { dependencies: RuntimePackages } {
  for (const [name, source] of Object.entries(extensions)) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) || name in manifest.dependencies) throw new Error(`无效或重复的运行时扩展：${name}`);
    if (!source.startsWith('file:') || !source.endsWith('.tgz')) throw new Error('运行时扩展必须来自已审阅的本地 tgz');
  }
  return { ...manifest, dependencies: { ...manifest.dependencies, ...extensions } };
}

export function parseRuntimePackages(value: string | undefined): RuntimePackages {
  if (!value?.trim()) return {};
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('runtimePackages 必须是 { 包名: 来源 } 对象');
  for (const [name, spec] of Object.entries(parsed)) {
    if (typeof spec !== 'string' || !spec.trim()) throw new Error(`runtimePackages.${name} 必须是非空来源`);
  }
  return parsed as RuntimePackages;
}

/** Replace sources of packages the runtime already bundles; adding packages stays a manifest change. */
export function applyRuntimePackages<T extends { dependencies: Record<string, string> }>(manifest: T, packages: RuntimePackages): T {
  for (const name of Object.keys(packages)) {
    if (!(name in manifest.dependencies)) throw new Error(`runtimePackages 只能替换运行时已有的依赖：${name}`);
  }
  return { ...manifest, dependencies: { ...manifest.dependencies, ...packages } };
}

/** Keep local release archives relocatable without recording the builder's paths. */
export async function stageRuntimePackages(packages: RuntimePackages, runtime: string): Promise<RuntimePackages> {
  const archives = new Map<string, string>();
  const visiting = new Set<string>();
  async function stage(source: string): Promise<string> {
    const path = resolve(source.slice(5));
    if (archives.has(path)) return archives.get(path)!;
    if (visiting.has(path)) throw new Error(`循环的本地归档依赖：${path}`);
    if (!path.endsWith('.tgz') || !(await stat(path)).isFile()) throw new Error('runtimePackages 必须使用本地 tgz 归档');
    visiting.add(path);
    let bytes = await readFile(path);
    const manifest = JSON.parse((await tar('tar', ['-xOf', path, 'package/package.json'])).stdout);
    let changed = false;
    const bundled = new Map<string, string>();
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
        if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
        const dependency = await stage(`file:${resolve(dirname(path), spec.slice(5))}`);
        const archive = resolve(runtime, dependency.slice(5));
        const child = JSON.parse((await tar('tar', ['-xOf', archive, 'package/package.json'])).stdout);
        if (child.name !== name) throw new Error(`本地归档包名不匹配：${name}`);
        // npm's bundled dependency format keeps exact private archives with
        // their parent, including when two parents need different versions.
        manifest[field][name] = child.version;
        bundled.set(name, archive);
        changed = true;
      }
    }
    if (changed) {
      const directory = await mkdtemp(resolve(tmpdir(), 'worka-runtime-package-'));
      try {
        const env = { ...process.env, COPYFILE_DISABLE: '1' };
        await tar('tar', ['-xzf', path, '-C', directory], { env });
        for (const [name, archive] of bundled) {
          const unpacked = await mkdtemp(resolve(directory, 'dependency-'));
          await tar('tar', ['-xzf', archive, '-C', unpacked], { env });
          const target = resolve(directory, 'package/node_modules', name);
          await mkdir(dirname(target), { recursive: true });
          await rm(target, { recursive: true, force: true });
          await cp(resolve(unpacked, 'package'), target, { recursive: true, preserveTimestamps: true });
        }
        const previous = manifest.bundleDependencies ?? manifest.bundledDependencies ?? [];
        manifest.bundleDependencies = [...new Set([...(previous === true ? Object.keys(manifest.dependencies ?? {}) : previous), ...bundled.keys()])];
        delete manifest.bundledDependencies;
        const file = resolve(directory, 'package/package.json'), timestamps = await stat(file);
        await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
        await utimes(file, timestamps.atime, timestamps.mtime);
        // npm archives often omit directory entries. Extraction creates them at
        // the current time; normalize those and omit macOS metadata/gzip time.
        async function normalizeDirectories(path: string) {
          for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await normalizeDirectories(resolve(path, entry.name));
          await utimes(path, 0, 0);
        }
        await normalizeDirectories(resolve(directory, 'package'));
        const archive = resolve(directory, 'relocated.tar');
        const owners = process.platform === 'linux'
          ? ['--owner=root:0', '--group=root:0']
          : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root'];
        await tar('tar', ['--format=ustar', ...owners, '-cf', archive, '-C', directory, 'package'], { env });
        bytes = gzipSync(await readFile(archive));
      } finally { await rm(directory, { recursive: true, force: true }); }
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    const relative = `packages/${digest}.tgz`;
    await mkdir(resolve(runtime, 'packages'), { recursive: true });
    await writeFile(resolve(runtime, relative), bytes);
    const result = `file:./${relative}`;
    visiting.delete(path);
    archives.set(path, result);
    return result;
  }
  const staged: RuntimePackages = {};
  for (const [name, source] of Object.entries(packages)) {
    if (!source.startsWith('file:')) { staged[name] = source; continue; }
    staged[name] = await stage(source);
  }
  return staged;
}
