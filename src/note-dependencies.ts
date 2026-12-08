import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { glob, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { satisfies, validRange } from 'semver';
import { createRequire } from 'node:module';
import { MANAGED_DEPENDENCIES, noteBuildManifest } from './build-cache';
import { parseNoteBuildLock, portableBusinessLock, assertBusinessLockComplete, sameBusinessDependencyInputs } from './note-build-lock';
import { assertBuildRegistry, sameLocalPackageInputs } from './note-build-environment';
import { snapshotSource, sourceFingerprint } from './updates/source-tree';
import { readBuildSeal } from '../scripts/app-backup.mjs';

const pending = new Map<string, Promise<void>>();
const stable = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const optional = (path: string) => readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });

/** Locate the release package through its public entry, not an unexported manifest subpath. */
export function resolveHostPackageDirectory(name: string, anchor: string): string {
  const require = createRequire(anchor);
  const matches = (directory: string): boolean => {
    try { return JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8')).name === name; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  };
  let entry: string | undefined;
  try { entry = require.resolve(name); }
  catch (error) {
    if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  if (entry) {
    let directory = dirname(entry);
    for (;;) {
      if (matches(directory)) return realpathSync(directory);
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    throw new Error(`Host package ${name} has no matching package root for ${entry}`);
  }
  // Declaration-only packages (notably @types) have no runtime entry. Search
  // Node's own package lookup directories, validating the exact package name.
  for (const lookup of require.resolve.paths(name) ?? []) {
    const directory = resolve(lookup, name);
    if (matches(directory)) return realpathSync(directory);
  }
  throw new Error(`Host package ${name} is not installed at ${anchor}`);
}

/** Shared business graph; framework/toolchain packages are links to this release. */
export async function prepareNoteDependencies(options: {
  directory: string; dataRoot: string; packageRoot: string; registry?: string; previousDirectory?: string;
  install(directory: string, frozen: boolean, resolveOnly?: boolean): Promise<void>;
  onDiagnostic?(error: Error): void;
}) {
  const { directory, dataRoot, packageRoot, registry } = options;
  if (await readBuildSeal(directory)) throw new Error('已封存的构建不能原地修改，请创建新的构建版本');
  const authored = JSON.parse(await optional(resolve(directory, 'package.json')) ?? '{}');
  const manifest = noteBuildManifest(authored);
  const versions = { ...MANAGED_DEPENDENCIES };
  for (const [name, path] of [['@dsh-workbench/runtime', 'runtime'], ['@dsh-workbench/react', 'react'], ['@realiz3r/worka-runtime', 'runtime'], ['@realiz3r/worka-react', 'react'], ['@realiz3r/worka-ui', 'ui'], ['@realiz3r/worka', 'runtime/contracts']])
    versions[name!] = JSON.parse(await readFile(resolve(packageRoot, 'sdk', path!, 'package.json'), 'utf8')).version;
  const validateHostRequirements = (pkg: Record<string, any>) => {
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
      for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
        if (!(name in MANAGED_DEPENDENCIES) || spec === MANAGED_DEPENDENCIES[name]) continue;
        if (typeof spec !== 'string' || !validRange(spec) || !satisfies(versions[name]!, spec)) throw Error(`依赖要求 ${name}@${String(spec)}，与宿主 ${versions[name]} 不兼容`);
      }
  };
  validateHostRequirements(authored);
  let text = await optional(resolve(directory, 'bun.lock'));
  const binary = await readFile(resolve(directory, 'bun.lockb')).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
  if (text === undefined && !binary && options.previousDirectory) {
    const previous = options.previousDirectory;
    const [priorManifest, priorLock] = await Promise.all([
      optional(resolve(previous, 'package.json')),
      optional(resolve(previous, '.build/bun.lock')),
    ]);
    if (priorManifest && priorLock && sameBusinessDependencyInputs(JSON.parse(priorManifest), authored, MANAGED_DEPENDENCIES)) {
      const parsed = parseNoteBuildLock(priorLock);
      const local = !!manifest.workspaces || Object.entries(parsed.packages).some(([name, descriptor]) => !(name in MANAGED_DEPENDENCIES) && /@(?:file|link):/.test(String(descriptor[0])));
      if (!local || await sameLocalPackageInputs(previous, directory)) {
        assertBusinessLockComplete(parsed, authored, MANAGED_DEPENDENCIES);
        text = priorLock;
      }
    }
  }
  let lock: string | undefined;
  if (text) {
    const original = parseNoteBuildLock(text);
    assertBusinessLockComplete(original, authored, MANAGED_DEPENDENCIES);
    const business = portableBusinessLock(original, manifest, MANAGED_DEPENDENCIES);
    if (registry) assertBuildRegistry(business, registry);
    lock = JSON.stringify(business);
  }
  const local = !!manifest.workspaces || !!manifest.scripts || !!manifest.patchedDependencies || Object.values({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies }).some(spec => typeof spec === 'string' && /^(file:|workspace:|link:|\.\.?\/)/.test(spec));
  // Local package source (not just its manifest) participates in the cache key.
  let localVersion: unknown;
  if (local) {
    const paths = new Set<string>();
    for (const spec of Object.values({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies })) {
      if (typeof spec === 'string' && /^(file:|link:|\.\.?\/)/.test(spec)) paths.add(spec.replace(/^(file:|link:)/, ''));
    }
    const workspaces = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages ?? [];
    for await (const path of glob(workspaces, { cwd: directory })) paths.add(path);
    const hashes: Record<string, string> = {};
    for (const path of [...paths].sort()) {
      const target = resolve(directory, path), suffix = relative(directory, target);
      if (!suffix || suffix === '..' || suffix.startsWith('../') || isAbsolute(suffix)) throw Error('本地业务依赖必须位于便笺源码目录内');
      hashes[path] = await sourceFingerprint(target);
    }
    localVersion = manifest.scripts || manifest.patchedDependencies ? await sourceFingerprint(directory) : { packages: hashes, name: manifest.name, version: manifest.version };
  }
  const inputs = Object.fromEntries(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions', 'trustedDependencies', 'workspaces', 'scripts', 'patchedDependencies', 'catalog', 'catalogs', 'packageExtensions', 'engines', 'os', 'cpu'].filter(field => manifest[field] !== undefined).map(field => [field, manifest[field]]));
  const key = createHash('sha256').update(stable({ inputs, lock, binary: lock ? undefined : binary?.toString('base64'), localVersion, registry, packageRoot, host: MANAGED_DEPENDENCIES })).digest('hex');
  const root = resolve(dataRoot, 'deps'), cache = resolve(root, key);
  let task = pending.get(cache);
  if (!task) {
    task = (async () => {
      if (await optional(resolve(cache, 'ready.json'))) return;
      await mkdir(root, { recursive: true });
      const stage = resolve(root, `${key}.tmp-${randomUUID()}`);
      try {
        await mkdir(stage);
        if (local) await snapshotSource(directory, stage);
        await writeFile(resolve(stage, 'package.json'), JSON.stringify({ ...manifest, name: manifest.name ?? 'worka-note-dependencies', private: true }));
        if (lock) await writeFile(resolve(stage, 'bun.lock'), lock);
        else if (binary) {
          await writeFile(resolve(stage, 'package.json'), JSON.stringify(authored));
          await writeFile(resolve(stage, 'bun.lockb'), binary);
          await options.install(stage, true, true);
          const converted = parseNoteBuildLock(await readFile(resolve(stage, 'bun.lock'), 'utf8'));
          assertBusinessLockComplete(converted, authored, MANAGED_DEPENDENCIES);
          await writeFile(resolve(stage, 'bun.lock'), JSON.stringify(portableBusinessLock(converted, manifest, MANAGED_DEPENDENCIES)));
          await rm(resolve(stage, 'bun.lockb'), { force: true });
          await writeFile(resolve(stage, 'package.json'), JSON.stringify(manifest));
        }
        const hasBusiness = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(field => Object.keys(manifest[field] ?? {}).length) || !!manifest.workspaces;
        if (hasBusiness) await options.install(stage, !!(lock || binary));
        const resolvedLock = await optional(resolve(stage, 'bun.lock'));
        if (resolvedLock) {
          const graph = parseNoteBuildLock(resolvedLock);
          if (registry) assertBuildRegistry(graph, registry);
          for (const entry of Object.values(graph.packages)) {
            const metadata = entry.find(value => value && typeof value === 'object' && !Array.isArray(value));
            if (metadata) validateHostRequirements(metadata as Record<string, any>);
          }
        }
        await mkdir(resolve(stage, 'node_modules'), { recursive: true });
        const host = { ...Object.fromEntries([...Object.keys(MANAGED_DEPENDENCIES), 'tailwindcss'].map(name => [name,
          name === '@realiz3r/worka-ui' ? resolve(packageRoot, 'sdk/ui') : (name === '@dsh-workbench/react' || name === '@realiz3r/worka-react') ? resolve(packageRoot, 'sdk/react') : (name === '@dsh-workbench/runtime' || name === '@realiz3r/worka-runtime') ? resolve(packageRoot, 'sdk/runtime') : name === '@realiz3r/worka' ? resolve(packageRoot, 'sdk/runtime/contracts') : resolveHostPackageDirectory(name, resolve(packageRoot, 'package.json'))])),
          '@types/react': resolveHostPackageDirectory('@types/react', resolve(packageRoot, 'sdk/react/package.json')),
          '@types/react-dom': resolveHostPackageDirectory('@types/react-dom', resolve(packageRoot, 'sdk/react/package.json')) };
        for (const [name, source] of Object.entries(host)) {
          const target = resolve(stage, 'node_modules', name);
          await mkdir(dirname(target), { recursive: true });
          await rm(target, { recursive: true, force: true });
          await symlink(await realpath(source), target, 'dir');
        }
        await writeFile(resolve(stage, 'ready.json'), JSON.stringify({ key }));
        await rename(stage, cache).catch(async error => { if (!await optional(resolve(cache, 'ready.json'))) throw error; });
      } finally { await rm(stage, { recursive: true, force: true }); }
    })();
    pending.set(cache, task);
    task.finally(() => { if (pending.get(cache) === task) pending.delete(cache); }).catch(() => {});
  }
  await task;
  const source = resolve(cache, 'node_modules'), target = resolve(directory, 'node_modules');
  let previous = 'absent';
  try {
    // Keep this private build-folder replacement together so concurrent callers
    // cannot interleave removal and link creation within the host process.
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing) {
      previous = existing.isSymbolicLink() ? `link to ${readlinkSync(target)}` : existing.isDirectory() ? 'directory' : 'file';
      rmSync(target, { recursive: true, force: true });
    }
    symlinkSync(source, target, 'dir');
  } catch (cause) {
    const error = new Error(`Failed to link note dependencies from ${source} to ${target} (previous target: ${previous}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    options.onDiagnostic?.(error);
    throw error;
  }
  await mkdir(resolve(directory, '.build'), { recursive: true });
  await writeFile(resolve(directory, '.build/deps.json'), JSON.stringify({ key }));
  const resolved = await optional(resolve(cache, 'bun.lock'));
  if (resolved) await writeFile(resolve(directory, '.build/bun.lock'), resolved);
}

/** Retained outputs have bundled code; the dependency graph is only build-time input. */
export async function releaseNoteBuildDependencies(directory: string) {
  // Completed versions have already released their temporary dependencies. App
  // backups may reference these bytes, so startup must not rewrite them.
  if (await readBuildSeal(directory)) return;
  // Metafiles outlive temporary links. Keep dependency inputs identifiable as
  // packages when a retained build is published after node_modules is removed.
  const roots = await Promise.all(['@dsh-workbench/runtime', '@dsh-workbench/react', '@realiz3r/worka'].map(async name => {
    const path = await realpath(resolve(directory, 'node_modules', name)).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
    return path ? { name, path } : undefined;
  }));
  for (const kind of ['view', 'styles', 'worker', 'actions', 'tailwind']) {
    const path = resolve(directory, '.build', `.publication-${kind}.json`), text = await optional(path);
    if (!text) continue;
    const graph = JSON.parse(text);
    if (!graph.inputs || typeof graph.inputs !== 'object') continue;
    graph.inputs = Object.fromEntries(Object.entries(graph.inputs).map(([file, value]) => {
      const absolute = resolve(directory, file);
      const root = roots.find(root => root && (absolute === root.path || absolute.startsWith(root.path + '/')));
      return [root ? 'node_modules/' + root.name + '/' + relative(root.path, absolute) : file, value];
    }));
    await writeFile(path, JSON.stringify(graph));
  }
  await rm(resolve(directory, 'node_modules'), { recursive: true, force: true });
  for (const name of ['.sdk', '.dsh-tailwind.css', '.dsh-tailwind-input.css']) await rm(resolve(directory, name), { recursive: true, force: true });
}

/** Startup-only collection: retained candidates pin graphs via their build receipt. */
export async function collectNoteDependencies(dataRoot: string) {
  const live = new Set<string>();
  const children = (path: string) => readdir(path, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const note of await children(resolve(dataRoot, 'builds'))) {
    if (!note.isDirectory()) continue;
    const root = resolve(dataRoot, 'builds', note.name);
    await rm(resolve(root, 'package-cache'), { recursive: true, force: true });
    for (const build of await children(root)) {
      if (!build.isDirectory()) continue;
      const directory = resolve(root, build.name);
      const receipt = await optional(resolve(directory, '.build/deps.json'));
      if (receipt) { const { key } = JSON.parse(receipt); if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid dependency cache receipt'); live.add(key); }
      await releaseNoteBuildDependencies(directory);
    }
  }
  for (const entry of await children(resolve(dataRoot, 'deps'))) {
    if ((/^[a-f0-9]{64}$/.test(entry.name) || /^[a-f0-9]{64}\.tmp-/.test(entry.name)) && !live.has(entry.name))
      await rm(resolve(dataRoot, 'deps', entry.name), { recursive: true, force: true });
  }
  await rm(resolve(dataRoot, 'package-cache-seed'), { recursive: true, force: true });
}
