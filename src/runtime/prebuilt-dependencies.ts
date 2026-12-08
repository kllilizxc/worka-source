import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { BASE_DEPENDENCIES, SDK_DEPENDENCIES } from '../build-cache';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const RUNTIME_DEPENDENCIES = 'runtime-dependencies.json';
export const privateRuntimeDependencyPath = (path: string) => path.split(/[\\/]/).some(part => /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|auth\.json|credentials\.(?:json|ya?ml)|secrets\.(?:json|ya?ml)|state\.sqlite|desktop\.log|\.ssh|\.aws|\.gnupg)$|\.(?:pem|key)$/i.test(part));
/** File-format signatures only; this does not infer a binary's minimum OS or CPU features. */
export function runtimeNativeFile(path: string, bytes: Uint8Array, declaredExecutable = false): boolean {
  if (declaredExecutable) {
    if (bytes.includes(0)) return true;
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return true; }
  }
  if (/\.(?:node|exe|dll|dylib)$|\.so(?:\.\d+)*$/i.test(path)) return true;
  const magic = Buffer.from(bytes.subarray(0, 4)).toString('hex');
  return magic === '7f454c46' || magic.startsWith('4d5a') || ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(magic);
}
type NativeRequirement = 'platform' | 'node';
/** Only declared standalone executables can shed the legacy blanket Node ABI constraint. */
export function nativeRequirement(files: Iterable<string>, executables: ReadonlySet<string>): NativeRequirement | undefined {
  const native = [...files];
  if (!native.length) return;
  return native.some(file => /\.(?:node|dll|dylib)$|\.so(?:\.\d+)*$/i.test(file) || !executables.has(file) && !/\.exe$/i.test(file)) ? 'node' : 'platform';
}
export const packageRuntimeTarget = (manifest: Record<string, unknown>) => ['os', 'cpu', 'libc'].some(key => Array.isArray(manifest[key]) && (manifest[key] as unknown[]).some(value => value !== 'any'));

export interface RuntimeTarget { platform: string; arch: string; nodeAbi?: string; libc?: 'glibc' | 'musl' }
export interface RuntimeDependencies {
  schemaVersion: 1;
  roots: string[];
  /** Output-relative regular files whose execute bits must survive transport. */
  executables?: string[];
  packages: Array<{ path: string; name: string; version: string }>;
  /** Node ABI is needed only for addons and unclassified native libraries. */
  target?: RuntimeTarget;
}
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const sdk = (name: string) => Object.hasOwn(SDK_DEPENDENCIES, name);
export const packageName = (name: unknown): name is string => typeof name === 'string' && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name);
function assertName(name: string) { if (!packageName(name) || sdk(name)) throw new Error(`无效运行时依赖名称：${name}`); }
const within = (root: string, path: string) => { const tail = relative(root, path); return tail === '' || !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep); };
function packagePath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  const parts = path.split('/');
  while (parts.length) {
    if (parts.shift() !== 'node_modules') return false;
    let name = parts.shift();
    if (name?.startsWith('@')) name += '/' + parts.shift();
    if (!packageName(name) || sdk(name)) return false;
  }
  return path.length > 0;
}
export function parseRuntimeDependencies(value: unknown): RuntimeDependencies {
  if (!object(value) || value.schemaVersion !== 1 || !Array.isArray(value.roots) || !value.roots.every((name: unknown) => packageName(name) && !sdk(name))
    || new Set(value.roots).size !== value.roots.length || !Array.isArray(value.packages) || !value.packages.length
    || !value.packages.every((item: unknown) => object(item) && packagePath(item.path) && packageName(item.name) && !sdk(item.name) && typeof item.version === 'string' && !!item.version)
    || new Set(value.packages.map((item: any) => item.path)).size !== value.packages.length
    || value.roots.some((name: string) => !value.packages.some((item: any) => item.path === 'node_modules/' + name))) throw new Error('无效运行时依赖清单');
  if (value.executables !== undefined && (!Array.isArray(value.executables) || new Set(value.executables).size !== value.executables.length
    || !value.executables.every((path: unknown) => typeof path === 'string' && path.startsWith('node_modules/')
      && path.split('/').every(part => !!part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f]/.test(part) && !/[. ]$/.test(part))
      && !privateRuntimeDependencyPath(path) && value.packages.some((pkg: any) => path.startsWith(pkg.path + '/'))
      && !value.packages.some((pkg: any) => path === pkg.path)))) throw new Error('无效运行依赖可执行文件清单');
  parseRuntimeTarget(value.target);
  return value as RuntimeDependencies;
}
function parseRuntimeTarget(target: unknown): RuntimeTarget | undefined {
  if (target !== undefined && (!object(target) || typeof target.platform !== 'string' || !target.platform || typeof target.arch !== 'string' || !target.arch
    || target.nodeAbi !== undefined && (typeof target.nodeAbi !== 'string' || !/^\d+$/.test(target.nodeAbi)) || target.libc !== undefined && !['glibc', 'musl'].includes(target.libc))) throw new Error('无效原生运行时目标');
  return target as RuntimeTarget | undefined;
}
function libc(): RuntimeTarget['libc'] {
  if (process.platform !== 'linux') return undefined;
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return report?.header?.glibcVersionRuntime ? 'glibc' : 'musl';
}
export function runtimeTarget(required: NativeRequirement, actual?: RuntimeTarget): RuntimeTarget {
  if (!actual && required === 'node' && process.versions.bun) throw new Error('原生依赖必须使用实际后台 Node 运行时目标，不能使用 Bun ABI');
  const { nodeAbi, ...platform } = actual ?? { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules, ...(process.platform === 'linux' ? { libc: libc() } : {}) };
  if (required === 'node' && !nodeAbi) throw new Error('原生运行依赖缺少目标平台、架构和 Node ABI');
  return required === 'node' ? { ...platform, nodeAbi } : platform;
}
/** Requirements come from verified files; legacy receipts keep their original bytes. */
export function assertRuntimeTarget(value: unknown, required: NativeRequirement | undefined, actual?: RuntimeTarget): void {
  const target = parseRuntimeTarget(value);
  if (required && !target) throw new Error('原生运行依赖缺少目标平台和架构');
  if (required === 'node' && !target?.nodeAbi) throw new Error('原生运行依赖缺少 Node ABI');
  if (!target) return;
  actual ??= runtimeTarget(required ?? 'platform');
  if (target.platform !== actual.platform || target.arch !== actual.arch || required === 'node' && target.nodeAbi !== actual.nodeAbi || target.libc !== actual.libc)
    throw new Error('预构建原生依赖与当前后台 Node 平台、架构、ABI 或 libc 不兼容，请作者为此运行环境重新构建发布；不会安装依赖');
}
export function authoredRuntimeDependencies(manifest: unknown): string[] {
  if (!object(manifest)) return [];
  const names = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies });
  for (const name of names) if (!packageName(name)) throw new Error(`无效运行时依赖名称：${name}`);
  return names.filter(name => !sdk(name) && !Object.hasOwn(BASE_DEPENDENCIES, name));
}
/** Bun 1.3.11 omits external output imports; its input graph is conservative (may retain tree-shaken imports). */
export function runtimeDependencyRoots(manifest: unknown, metadata: unknown, authored: string[]): string[] {
  const roots = new Set<string>(), builtins = new Set([...builtinModules, ...builtinModules.map(name => 'node:' + name)]);
  if (!object(metadata) || !object(metadata.inputs)) throw new Error('缺少后台依赖编译图');
  for (const input of Object.values(metadata.inputs)) {
    if (!object(input) || !Array.isArray(input.imports)) throw new Error('无效后台依赖编译图');
    for (const item of input.imports) {
      if (!object(item) || !item.external || typeof item.path !== 'string' || builtins.has(item.path)) continue;
      const name = item.path.startsWith('@') ? item.path.split('/').slice(0, 2).join('/') : item.path.split('/')[0]!;
      // The compiler also marks consumed local macro imports external. Only our declared package externals are runtime roots.
      if (authored.includes(name)) roots.add(name);
    }
  }
  const declared = object(manifest) ? manifest.bundleDependencies ?? manifest.bundledDependencies : undefined;
  const dynamic = declared === true ? authored : declared === undefined || declared === false ? [] : declared;
  if (!Array.isArray(dynamic)) throw new Error('bundleDependencies 必须是依赖名称数组或布尔值');
  for (const name of dynamic) {
    assertName(name);
    if (!authored.includes(name)) throw new Error(`动态运行时依赖未声明：${name}`);
    roots.add(name);
  }
  return [...roots].sort();
}
function supports(values: unknown, current: string | undefined): boolean {
  if (values === undefined) return true;
  if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) throw new Error('无效依赖平台声明');
  if (!current) return false;
  return !values.includes('!' + current) && (!values.some(value => !value.startsWith('!')) || values.includes(current) || values.includes('any'));
}

type InstalledPackage = { directory: string; manifest: Record<string, any>; path: string };
type Installation = { directory: string; cacheDirectory?: string; target?: RuntimeTarget };
async function dependencyResolver(input: Installation) {
  const installation = await realpath(input.directory), modules = resolve(installation, 'node_modules');
  const allowed = [modules, ...(input.cacheDirectory ? [await realpath(input.cacheDirectory)] : [])];
  const check = (path: string) => { if (!allowed.some(root => within(root, path))) throw new Error('运行时依赖越过本次构建安装目录或便笺缓存'); };
  async function locate(name: string, from: string): Promise<Omit<InstalledPackage, 'path'> | undefined> {
    assertName(name); // Validate every transitive name before touching the filesystem.
    for (let cursor = from; ; cursor = dirname(cursor)) {
      const candidate = resolve(cursor, 'node_modules', name);
      if (cursor !== installation && !allowed.some(root => within(root, cursor))) break;
      try {
        if (basename(cursor) === 'node_modules') continue;
        const directory = await realpath(candidate); check(directory);
        const manifestPath = await realpath(resolve(directory, 'package.json')); check(manifestPath);
        if (!within(directory, manifestPath)) throw new Error('运行时依赖清单越过包目录');
        const manifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
        if (!object(manifest) || !packageName(manifest.name) || sdk(manifest.name) || typeof manifest.version !== 'string' || !manifest.version) throw new Error(`运行时依赖身份无效：${name}`);
        return { directory, manifest };
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (cursor === installation || allowed.slice(1).includes(cursor)) break;
    }
  }
  return { installation, check, locate };
}

/** SDK-aware helpers retain their existing bundled behavior; never copy the host SDK implementation. */
export async function sdkDependentRuntimeRoots(input: Installation & { roots: string[] }): Promise<string[]> {
  if (!input.roots.length) return [];
  const { installation, locate } = await dependencyResolver(input);
  const platform = input.target?.platform ?? process.platform, arch = input.target?.arch ?? process.arch, family = input.target?.libc ?? libc();
  async function touchesSdk(name: string, from: string, seen: Set<string>): Promise<boolean> {
    if (sdk(name)) return true; // The SDK boundary is identified, not read or copied.
    const found = await locate(name, from);
    if (!found || seen.has(found.directory)) return false; // Missing required edges are checked by the compiler/freezer.
    seen.add(found.directory);
    if (!supports(found.manifest.os, platform) || !supports(found.manifest.cpu, arch) || !supports(found.manifest.libc, family)) return false;
    for (const child of Object.keys({ ...found.manifest.dependencies, ...found.manifest.optionalDependencies, ...found.manifest.peerDependencies }))
      if (await touchesSdk(child, found.directory, seen)) return true;
    return false;
  }
  const bundled: string[] = [];
  for (const name of input.roots) if (await touchesSdk(name, installation, new Set())) bundled.push(name);
  return bundled;
}

/** Freeze the installed production graph, using ordinary Node package layout, without running package hooks. */
export async function freezeRuntimeDependencies(input: Installation & { outputDirectory: string; roots: string[]; optionalRoots?: readonly string[]; external?: (name: string, range: unknown) => boolean }): Promise<RuntimeDependencies | undefined> {
  const { installation, check, locate } = await dependencyResolver(input);
  const platform = input.target?.platform ?? process.platform, arch = input.target?.arch ?? process.arch, family = input.target?.libc ?? libc();
  const placed = new Map<string, InstalledPackage>(), queue: InstalledPackage[] = [];
  async function place(name: string, from: string, parentPath = '', optional = false, range?: unknown) {
    if (!packageName(name)) throw new Error(`无效运行时依赖名称：${name}`);
    // Desktop plugins share explicitly declared host peers instead of freezing a second identity.
    if (input.external?.(name, range)) return;
    const found = await locate(name, from);
    if (!found) { if (optional) return; throw new Error(`运行时依赖缺失：${name}`); }
    if (!supports(found.manifest.os, platform) || !supports(found.manifest.cpu, arch) || !supports(found.manifest.libc, family)) {
      if (optional) return;
      throw new Error(`运行时依赖平台不匹配：${name}`);
    }
    // Reuse only an identical installed package visible through Node's ancestor lookup.
    for (let cursor = parentPath; ; cursor = cursor.includes('/node_modules/') ? cursor.slice(0, cursor.lastIndexOf('/node_modules/')) : '') {
      const visible = placed.get((cursor ? cursor + '/' : '') + 'node_modules/' + name);
      if (visible) { if (visible.directory === found.directory) return; break; }
      if (!cursor) break;
    }
    const path = (parentPath ? parentPath + '/' : '') + 'node_modules/' + name;
    if (placed.has(path)) throw new Error(`运行时依赖冲突：${name}`);
    const item = { ...found, path }; placed.set(path, item); queue.push(item);
  }
  for (const name of input.roots) await place(name, installation, '', input.optionalRoots?.includes(name));
  for (let index = 0; index < queue.length; index++) {
    const parent = queue[index]!, manifest = parent.manifest;
    const optional = new Set([...Object.keys(manifest.optionalDependencies ?? {}), ...Object.entries(manifest.peerDependenciesMeta ?? {}).filter(([name, value]) => !Object.hasOwn(manifest.dependencies ?? {}, name) && object(value) && value.optional === true).map(([name]) => name)]);
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }))
      await place(name, parent.directory, parent.path, optional.has(name), { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }[name]);
  }
  await rm(resolve(input.outputDirectory, 'node_modules'), { recursive: true, force: true });
  await rm(resolve(input.outputDirectory, RUNTIME_DEPENDENCIES), { force: true });
  if (!queue.length) return;
  const native = new Set<string>(), binaries = new Set<string>();
  const executables: string[] = [];
  const platformBound = queue.some(item => packageRuntimeTarget(item.manifest));
  async function copy(directory: string, destination: string, packageRoot: string, packageBins: Set<string>, ancestors = new Set<string>()) {
    const canonical = await realpath(directory); check(canonical);
    if (!within(packageRoot, canonical) || ancestors.has(canonical)) throw new Error('运行时依赖包含越界或循环链接');
    const next = new Set(ancestors).add(canonical);
    await mkdir(destination, { recursive: true });
    for (const entry of await readdir(canonical, { withFileTypes: true })) {
      if (['node_modules', '.git', '.DS_Store'].includes(entry.name) || entry.name.endsWith('.map')) continue;
      if (privateRuntimeDependencyPath(entry.name)) throw new Error('运行时依赖包含私有文件：' + entry.name);
      if (['.sdk', '.build'].includes(entry.name)) throw new Error('运行时依赖不能包含宿主 SDK 或构建目录');
      const source = await realpath(resolve(canonical, entry.name)); check(source);
      if (!within(packageRoot, source)) throw new Error('运行时依赖包含越界链接');
      const info = await lstat(source), target = resolve(destination, entry.name);
      if (info.isDirectory()) await copy(source, target, packageRoot, packageBins, next);
      else if (info.isFile()) {
        const bytes = await readFile(source), file = relative(input.outputDirectory, target).split(sep).join('/');
        if (info.mode & 0o111) executables.push(file);
        if (info.mode & 0o111 || packageBins.has(relative(packageRoot, source).split(sep).join('/'))) binaries.add(file);
        if (runtimeNativeFile(entry.name, bytes, binaries.has(file))) native.add(file);
        if (/\.(?:[cm]?js|css)$/i.test(entry.name) && /sourceMappingURL\s*=\s*data:/.test(bytes.toString('utf8'))) throw new Error('运行时依赖不能包含内联源码映射');
        await writeFile(target, bytes, { mode: info.mode });
      } else throw new Error('运行时依赖必须是普通文件');
    }
  }
  for (const item of queue) {
    const destination = resolve(input.outputDirectory, item.path);
    const bin = item.manifest.bin;
    const packageBins = new Set((typeof bin === 'string' ? [bin] : object(bin) ? Object.values(bin).filter((value): value is string => typeof value === 'string') : []).map(path => path.replace(/^\.\//, '')));
    await copy(item.directory, destination, item.directory, packageBins);
    // The frozen tree is loaded, never installed. Keep license/provenance fields and files.
    const manifest = { ...item.manifest }; delete manifest.scripts;
    await writeFile(resolve(destination, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  }
  const required = nativeRequirement(native, binaries) ?? (platformBound ? 'platform' : undefined);
  const result: RuntimeDependencies = { schemaVersion: 1, roots: input.roots.filter(name => placed.has('node_modules/' + name)).sort(), ...(executables.length ? { executables: executables.sort() } : {}), packages: queue.map(item => ({ path: item.path, name: item.manifest.name, version: item.manifest.version })), ...(required ? { target: runtimeTarget(required, input.target) } : {}) };
  await writeFile(resolve(input.outputDirectory, RUNTIME_DEPENDENCIES), JSON.stringify(result, null, 2) + '\n');
  return result;
}

/** Includes every frozen dependency byte, including licenses, for frontend-only backend identity. */
export async function runtimeDependenciesFingerprint(output: string): Promise<string> {
  const digest = createHash('sha256');
  async function visit(path: string, name: string): Promise<void> {
    let info;
    try { info = await lstat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (info.isSymbolicLink()) throw new Error('冻结运行时依赖不能包含链接');
    if (info.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) await visit(resolve(path, entry), name + '/' + entry);
    } else if (info.isFile()) { const bytes = await readFile(path); digest.update(JSON.stringify([name, bytes.length])); digest.update(bytes); }
    else throw new Error('冻结运行时依赖必须是普通文件');
  }
  await visit(resolve(output, RUNTIME_DEPENDENCIES), RUNTIME_DEPENDENCIES);
  await visit(resolve(output, 'node_modules'), 'node_modules');
  return digest.digest('hex');
}

/** Call only after the complete artifact is verified and copied into its owned output directory. */
export async function restoreRuntimeDependencyModes(output: string, metadata: RuntimeDependencies): Promise<void> {
  parseRuntimeDependencies(metadata);
  if (!metadata.executables?.length) return;
  if (!(await lstat(output)).isDirectory()) throw new Error('运行依赖输出目录不能包含链接');
  for (const file of metadata.executables) {
    let path = output;
    for (const part of file.split('/')) { path = resolve(path, part); if ((await lstat(path)).isSymbolicLink()) throw new Error('可执行运行依赖不能包含链接'); }
    const info = await lstat(path);
    if (!info.isFile()) throw new Error('可执行运行依赖必须是普通文件');
    await chmod(path, (info.mode & 0o666) | 0o111);
  }
}
