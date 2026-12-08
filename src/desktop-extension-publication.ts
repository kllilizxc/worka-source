import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import { satisfies, valid, validRange } from 'semver';
import { publicationFile, publishedDependencyFile } from './note-publication';
import { SerialLanes } from './execution/serial-lanes';
import { DesktopExtensionCompatibilityError } from './desktop-extension-errors';
import { isGitAttributes, protectPublicationIgnore, protectPublicationTransport, publicationGitAttributes } from './publication-transport';
import { assertRuntimeTarget, freezeRuntimeDependencies, nativeRequirement, packageName, packageRuntimeTarget, parseRuntimeDependencies, privateRuntimeDependencyPath, restoreRuntimeDependencyModes, runtimeNativeFile, runtimeTarget, RUNTIME_DEPENDENCIES, type RuntimeDependencies, type RuntimeTarget } from './runtime/prebuilt-dependencies';

/** Use the ordinary publication resolver when a desktop build prepares shared note source. */
export { completePublicationSource } from './publication-source-files';
export type { NotePublication } from './note-publication';

export const DESKTOP_EXTENSION = 'worka-extension.json';
export interface DesktopExtensionPublication {
  schemaVersion: 1;
  packageName: string;
  version: string;
  entry: string;
  capabilities: string[];
  files: Record<string, string>;
  integrity: string;
  /** Persistent provider data contract, frozen by the current publisher. */
  dataVersion: number;
  target?: RuntimeTarget;
  /** Authored executable files; dependency execute bits remain in the frozen closure receipt. */
  executables?: string[];
}
interface Manifest extends Record<string, any> { name: string; version: string }
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const within = (root: string, path: string) => { const tail = relative(root, path); return !tail || !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep); };
const hostPackage = (name: string) => name === '@realiz3r/worka' || name.startsWith('@deepseek-ai/') || name.startsWith('@dsh-workbench/');
function filePath(file: unknown): file is string {
  return typeof file === 'string' && (publicationFile(file) || publishedDependencyFile('worka-prebuilt/' + file))
    && !privateRuntimeDependencyPath(file) && file.split('/').every(part => !/[\\:\x00-\x1f]|[. ]$/.test(part))
    && !file.endsWith('.map') && file !== DESKTOP_EXTENSION;
}
function capabilities(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length || value.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name)))
    throw new Error('桌面后台需要明确且不重复的能力名称');
}
/** Validate author claims without loading the provider. Absence means unknown. */
function resources(value: unknown, declaredCapabilities: readonly string[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256 || new Set(value).size !== value.length || value.some(name => {
    if (typeof name !== 'string' || name.length > 256) return true;
    const match = /^extension\.([a-z][a-z0-9-]*)\.([A-Za-z][A-Za-z0-9_.-]*)$/.exec(name);
    return !match || !declaredCapabilities.includes(match[1]!);
  })) throw new Error('无效桌面后台资源声明');
  return [...value].sort();
}
/** The claim is covered by the receipt's package.json hash without changing its format. */
function providerResources(pkg: Manifest, declaredCapabilities: readonly string[]): string[] | undefined {
  const worka = pkg.worka;
  if (worka?.resourceManifestVersion === undefined) {
    return undefined;
  }
  if (worka.resourceManifestVersion !== 1 || worka.resources === undefined) throw new Error('无效桌面后台资源声明协议');
  return resources(worka.resources, declaredCapabilities);
}
function manifest(value: unknown): Manifest {
  if (!object(value) || !packageName(value.name) || typeof value.version !== 'string' || !valid(value.version)) throw new Error('桌面后台 package.json 缺少有效名称或版本');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    if (value[field] === undefined) continue;
    if (!object(value[field]) || Object.entries(value[field]).some(([name, range]) => !packageName(name) || typeof range !== 'string')) throw new Error(`无效桌面后台 ${field}`);
  }
  for (const [name, range] of Object.entries(value.peerDependencies ?? {})) if (!validRange(range as string)) throw new Error(`无效宿主依赖版本范围：${name}`);
  for (const name of Object.keys({ ...value.dependencies, ...value.optionalDependencies })) {
    if (hostPackage(name) || Object.hasOwn(value.peerDependencies ?? {}, name)) throw new Error(`共享宿主组件必须仅声明为 peerDependencies：${name}`);
  }
  if (value.worka !== undefined && (!object(value.worka) || value.worka.dataVersion !== undefined
    && (!Number.isSafeInteger(value.worka.dataVersion) || value.worka.dataVersion < 1))) throw new Error('无效后台数据版本');
  return value as Manifest;
}
function integrity(receipt: Omit<DesktopExtensionPublication, 'integrity'>) {
  return 'sha256-' + digest(Buffer.from(JSON.stringify({ schemaVersion: receipt.schemaVersion, packageName: receipt.packageName, version: receipt.version,
    entry: receipt.entry, capabilities: receipt.capabilities, files: Object.fromEntries(Object.entries(receipt.files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    ...(receipt.target ? { target: receipt.target } : {}), ...(receipt.executables ? { executables: receipt.executables } : {}),
    dataVersion: receipt.dataVersion })));
}
async function regularFile(root: string, file: string): Promise<Buffer> {
  if (!(await lstat(root)).isDirectory()) throw new Error('桌面后台目录不能包含符号链接');
  let path = root;
  for (const [index, part] of file.split('/').entries()) {
    path = resolve(path, part);
    const info = await lstat(path).catch(error => {
      if (file !== DESKTOP_EXTENSION && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`桌面后台发布缺少声明文件：${file}`, { cause: error });
      }
      throw error;
    });
    if (info.isSymbolicLink() || (index === file.split('/').length - 1 ? !info.isFile() : !info.isDirectory())) throw new Error(`桌面后台文件不能包含符号链接或特殊文件：${file}`);
  }
  return readFile(path);
}
async function emptyDirectory(directory: string) {
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory() || (await readdir(directory)).length) throw new Error('桌面后台发布目标必须是独立的空目录');
}
async function write(directory: string, file: string, bytes: Uint8Array) {
  await mkdir(dirname(resolve(directory, file)), { recursive: true });
  await writeFile(resolve(directory, file), bytes);
}
async function listFiles(directory: string, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(resolve(directory, prefix), { withFileTypes: true })) {
    const file = prefix + entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(directory, file + '/'));
    else if (entry.isFile()) files.push(file);
    else throw new Error(`桌面后台发布不能包含符号链接或特殊文件：${file}`);
  }
  return files.sort();
}
function assertBytes(file: string, bytes: Buffer) {
  if (!filePath(file)) throw new Error(`桌面后台发布文件不允许：${file}`);
  if (/\.(?:[cm]?js|css)$/i.test(file) && /sourceMappingURL\s*=\s*data:/.test(bytes.toString('utf8'))) throw new Error('桌面后台不能包含内联源码映射');
}
function supports(values: unknown, actual: string | undefined) {
  if (values === undefined) return true;
  if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) throw new Error('无效桌面后台平台声明');
  return !!actual && !values.includes('!' + actual) && (!values.some(value => !value.startsWith('!')) || values.includes(actual) || values.includes('any'));
}

/** Ordinary package metadata selects built files. No second author-maintained publication manifest or package hooks. */
export async function prepareDesktopExtension(source: string, target: string, options: { entry: string; capabilities: string[]; target?: RuntimeTarget }): Promise<string[]> {
  return prepareExtension(source, target, options, false);
}

/** Freeze an already-installed native package, whose npm payload may omit an authored files list. */
export async function snapshotInstalledDesktopExtension(source: string, target: string, options: { entry: string; capabilities: string[]; target?: RuntimeTarget }): Promise<string[]> {
  return prepareExtension(source, target, options, true);
}

async function prepareExtension(source: string, target: string, options: { entry: string; capabilities: string[]; target?: RuntimeTarget }, installed: boolean): Promise<string[]> {
  source = resolve(source); target = resolve(target);
  if (within(source, target) || within(target, source)) throw new Error('桌面后台发布目标必须独立于作者目录');
  const pkg = manifest(JSON.parse((await regularFile(source, 'package.json')).toString('utf8')));
  capabilities(options.capabilities);
  providerResources(pkg, options.capabilities);
  if (!filePath(options.entry) || !/\.(?:c|m)?js$/.test(options.entry) || options.entry.startsWith('node_modules/')) throw new Error('桌面后台入口必须是包内已编译的 JavaScript 文件');
  const installedInventory = installed && pkg.files === undefined;
  if (!installedInventory && (!Array.isArray(pkg.files) || !pkg.files.length || pkg.files.some((file: unknown) => typeof file !== 'string' || !file || file.startsWith('/') || file.split('/').includes('..') || /[\\:\x00-\x1f]/.test(file))))
    throw new Error('桌面后台 package.json 需要普通 files 发布清单');
  const patterns = (pkg.files ?? []).map((file: string) => file.replace(/^(?:\.\/)+/, '').replace(/\/$/, '')) as string[];
  const matches = (file: string, pattern: string) => file.split('/').some((_, index, parts) => matchesGlob(parts.slice(0, index + 1).join('/'), pattern));
  const selected = (file: string) => installedInventory || file === 'package.json' || /^(?:readme|licen[sc]e|copying|notice)(?:[._-].*)?$/i.test(file)
    || file === (typeof pkg.main === 'string' ? pkg.main.replace(/^(?:\.\/)+/, '') : undefined)
    || patterns.some(pattern => !pattern.startsWith('!') && matches(file, pattern)) && !patterns.some(pattern => pattern.startsWith('!') && matches(file, pattern.slice(1)));
  const authored: string[] = [];
  async function visit(prefix = '') {
    for (const entry of await readdir(resolve(source, prefix), { withFileTypes: true })) {
      const file = prefix + entry.name;
      if (['.git', 'node_modules', '.sdk', '.build'].includes(entry.name)) continue;
      if (entry.isDirectory()) await visit(file + '/');
      else if (selected(file)) {
        if (!entry.isFile()) throw new Error(`桌面后台发布不能包含符号链接：${file}`);
        if (!filePath(file)) throw new Error(`桌面后台发布文件不允许：${file}`);
        authored.push(file);
      }
    }
  }
  await visit();
  if (!authored.includes(options.entry)) throw new Error('桌面后台入口未在 package.json files 中发布');
  await emptyDirectory(target);
  const native = new Set<string>(), binaries = new Set<string>((typeof pkg.bin === 'string' ? [pkg.bin] : object(pkg.bin) ? Object.values(pkg.bin).filter((value): value is string => typeof value === 'string') : []).map(path => path.replace(/^(?:\.\/)+/, '')));
  const executables: string[] = [];
  for (const file of authored) {
    const bytes = await regularFile(source, file); assertBytes(file, bytes);
    const executable = !!((await lstat(resolve(source, file))).mode & 0o111);
    if (executable) executables.push(file);
    if (executable) binaries.add(file);
    if (runtimeNativeFile(file, bytes, binaries.has(file))) native.add(file);
    await write(target, file, bytes);
    if (executable) await chmod(resolve(target, file), 0o755);
  }
  const peers = pkg.peerDependencies ?? {};
  const roots = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies });
  const dependencies = await freezeRuntimeDependencies({ directory: source, outputDirectory: target, roots,
    optionalRoots: Object.keys(pkg.optionalDependencies ?? {}), target: options.target,
    external(name) {
      if (Object.hasOwn(peers, name)) return true;
      if (hostPackage(name)) throw new Error(`传递宿主依赖需要在根包 peerDependencies 中声明：${name}`);
      return false;
    } });
  const required = nativeRequirement(native, binaries);
  const platformTarget = required === 'node' || dependencies?.target?.nodeAbi ? runtimeTarget('node', options.target)
    : required || dependencies?.target || packageRuntimeTarget(pkg) ? runtimeTarget('platform', options.target) : undefined;
  // Transport may rewrite nested attributes too; finalize every such byte before recording hashes.
  const files = await protectPublicationIgnore(target, await protectPublicationTransport(target, await listFiles(target)));
  const hashes: Record<string, string> = Object.create(null);
  for (const file of files.sort()) { const bytes = await regularFile(target, file); assertBytes(file, bytes); hashes[file] = digest(bytes); }
  const body: Omit<DesktopExtensionPublication, 'integrity'> = { schemaVersion: 1, packageName: pkg.name, version: pkg.version, entry: options.entry,
    capabilities: [...options.capabilities], files: hashes, ...(platformTarget ? { target: platformTarget } : {}), ...(executables.length ? { executables: executables.sort() } : {}),
    dataVersion: pkg.worka?.dataVersion ?? 1 };
  const receipt = { ...body, integrity: integrity(body) };
  await write(target, DESKTOP_EXTENSION, Buffer.from(JSON.stringify(receipt, null, 2) + '\n'));
  await readDesktopExtension(target, options.target);
  return [DESKTOP_EXTENSION, ...files];
}

interface Verified { receipt: DesktopExtensionPublication; resources?: string[]; pkg: Manifest; dependencies?: RuntimeDependencies; peers: Map<string, string[]>; requiredPeers: Set<string> }
async function verify(directory: string, actualTarget?: RuntimeTarget, linkedPeers = false): Promise<Verified> {
  const receipt: DesktopExtensionPublication = JSON.parse((await regularFile(directory, DESKTOP_EXTENSION)).toString('utf8'));
  if (!object(receipt) || receipt.schemaVersion !== 1 || !packageName(receipt.packageName) || typeof receipt.version !== 'string' || !valid(receipt.version)
    || !filePath(receipt.entry) || !/\.(?:c|m)?js$/.test(receipt.entry) || receipt.entry.startsWith('node_modules/') || !object(receipt.files)) throw new Error('无效桌面后台发布回执');
  capabilities(receipt.capabilities);
  // Earlier schema-1 publishers omitted the implicit first data contract.
  // Verify their original receipt bytes before exposing that default to callers.
  const dataVersion = receipt.dataVersion === undefined ? 1 : receipt.dataVersion;
  if (!Number.isSafeInteger(dataVersion) || dataVersion < 1) throw new Error('无效后台数据版本');
  if (receipt.executables !== undefined && (!Array.isArray(receipt.executables) || new Set(receipt.executables).size !== receipt.executables.length
    || receipt.executables.some(file => !filePath(file) || file.startsWith('node_modules/') || !Object.hasOwn(receipt.files, file)))) throw new Error('无效桌面后台可执行文件清单');
  if (!Object.hasOwn(receipt.files, receipt.entry) || !Object.hasOwn(receipt.files, 'package.json') || !Object.hasOwn(receipt.files, '.gitattributes') || receipt.integrity !== integrity(receipt)) throw new Error('桌面后台发布完整性校验失败');
  const cached = new Map<string, Buffer>();
  const native = new Set<string>(), executables = new Set(receipt.executables);
  const aliases = new Set<string>();
  for (const [file, hash] of Object.entries(receipt.files)) {
    if (!filePath(file) || aliases.has(file.toLowerCase())) throw new Error(`无效或重名桌面后台文件：${file}`);
    aliases.add(file.toLowerCase());
    const bytes = await regularFile(directory, file); assertBytes(file, bytes);
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || digest(bytes) !== hash) throw new Error(`桌面后台文件校验失败：${file}`);
    if (isGitAttributes(file) && !publicationGitAttributes(bytes).equals(bytes)) throw new Error('桌面后台缺少保留发布字节的 Git 传输声明');
    if (runtimeNativeFile(file, bytes, executables.has(file))) native.add(file);
    if (file === 'package.json' || file === RUNTIME_DEPENDENCIES || file.endsWith('/package.json')) cached.set(file, bytes);
  }
  const pkg = manifest(JSON.parse(cached.get('package.json')!.toString('utf8')));
  if (pkg.name !== receipt.packageName || pkg.version !== receipt.version) throw new Error('桌面后台包身份与发布回执不匹配');
  if ((pkg.worka?.dataVersion ?? 1) !== dataVersion) throw new Error('后台数据版本与发布回执不匹配');
  const declaredResources = providerResources(pkg, receipt.capabilities);
  const peers = new Map<string, string[]>(Object.entries(pkg.peerDependencies ?? {}).map(([name, range]) => [name, [range as string]])), requiredPeers = new Set<string>();
  async function purgeTransientBytecodeCache(cacheDir: string): Promise<boolean> {
    const entries = await readdir(cacheDir, { withFileTypes: true });
    if (entries.some(entry => !entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.pyc'))) return false;
    await rm(cacheDir, { recursive: true, force: true });
    return true;
  }
  async function inspect(prefix = '') {
    for (const item of await readdir(resolve(directory, prefix), { withFileTypes: true })) {
      const file = prefix + item.name;
      if (!prefix && file === '.git' && !item.isSymbolicLink()) continue;
      if (linkedPeers && peers.has(file.slice('node_modules/'.length)) && file.startsWith('node_modules/') && item.isSymbolicLink()) continue;
      if (linkedPeers && item.name === '.DS_Store' && item.isFile() && !item.isSymbolicLink() && !Object.hasOwn(receipt.files, file)) {
        await rm(resolve(directory, file), { force: true });
        continue;
      }
      if (linkedPeers && item.name === '__pycache__' && item.isDirectory() && !item.isSymbolicLink()
        && !Object.keys(receipt.files).some(tracked => tracked.startsWith(file + '/'))
        && await purgeTransientBytecodeCache(resolve(directory, file))) {
        continue;
      }
      if (linkedPeers && item.name.endsWith('.app') && item.isDirectory() && !item.isSymbolicLink()
        && Object.hasOwn(receipt.files, file + '.zip')
        && !Object.keys(receipt.files).some(tracked => tracked.startsWith(file + '/'))) {
        continue;
      }
      if (item.isDirectory()) await inspect(file + '/');
      else if (!item.isFile() || file !== DESKTOP_EXTENSION && !Object.hasOwn(receipt.files, file)) throw new Error(`桌面后台包含未校验文件或符号链接：${file}`);
    }
  }
  await inspect();
  let dependencies: RuntimeDependencies | undefined;
  if (cached.has(RUNTIME_DEPENDENCIES)) {
    dependencies = parseRuntimeDependencies(JSON.parse(cached.get(RUNTIME_DEPENDENCIES)!.toString('utf8')));
  }
  const packages = new Map(dependencies?.packages.map(item => [item.path, item]) ?? []);
  for (const file of Object.keys(receipt.files).filter(file => file.startsWith('node_modules/'))) {
    const parts = file.split('/'), index = parts.lastIndexOf('node_modules');
    const path = parts.slice(0, index + (parts[index + 1]?.startsWith('@') ? 3 : 2)).join('/');
    if (!packages.has(path) || file === path) throw new Error(`桌面后台运行依赖未在闭包中声明：${file}`);
  }
  for (const executable of dependencies?.executables ?? []) {
    if (!Object.hasOwn(receipt.files, executable)) throw new Error('桌面后台可执行依赖未被校验清单覆盖');
    executables.add(executable);
  }
  const records: Array<[string, Record<string, any>]> = [['', pkg]];
  for (const item of packages.values()) {
    if (hostPackage(item.name) || peers.has(item.name)) throw new Error(`桌面后台不能复制共享宿主依赖：${item.name}`);
    const bytes = cached.get(item.path + '/package.json');
    if (!bytes) throw new Error(`桌面后台运行依赖闭包不完整：${item.path}`);
    const value = JSON.parse(bytes.toString('utf8'));
    if (!object(value) || value.name !== item.name || value.version !== item.version) throw new Error(`桌面后台运行依赖身份不匹配：${item.path}`);
    records.push([item.path, value]);
  }
  for (const [path, value] of records) {
    if (value.bin !== undefined) {
      if (typeof value.bin !== 'string' && !object(value.bin)) throw new Error('无效桌面后台可执行文件声明');
      for (const bin of typeof value.bin === 'string' ? [value.bin] : Object.values(value.bin)) {
        if (typeof bin !== 'string') throw new Error('无效桌面后台可执行文件声明');
        const file = (path ? path + '/' : '') + bin.replace(/^(?:\.\/)+/, '');
        if (!filePath(file)) throw new Error('无效桌面后台可执行文件路径');
        if (Object.hasOwn(receipt.files, file)) executables.add(file);
      }
    }
    if (packageRuntimeTarget(value) && !receipt.target) throw new Error('桌面后台缺少目标平台');
    for (const [field, actual] of [['os', receipt.target?.platform], ['cpu', receipt.target?.arch], ['libc', receipt.target?.libc]] as const)
      if (value[field] !== undefined && !supports(value[field], actual)) throw new Error(`桌面后台与声明目标平台不兼容：${path || pkg.name}`);
    const optional = new Set([...Object.keys(value.optionalDependencies ?? {}), ...Object.entries(value.peerDependenciesMeta ?? {}).filter(([name, meta]) => !Object.hasOwn(value.dependencies ?? {}, name) && object(meta) && meta.optional === true).map(([name]) => name)]);
    for (const [name, range] of Object.entries({ ...value.dependencies, ...value.optionalDependencies, ...value.peerDependencies })) {
      if (!packageName(name) || typeof range !== 'string') throw new Error('无效桌面后台依赖声明');
      if (peers.has(name)) {
        if (!validRange(range)) throw new Error(`无效宿主依赖范围：${name}`);
        peers.get(name)!.push(range);
        if (!optional.has(name)) requiredPeers.add(name);
        continue;
      }
      if (hostPackage(name)) throw new Error(`桌面后台传递宿主依赖未声明：${name}`);
      let found = false;
      for (let cursor = path; ; cursor = cursor.includes('/node_modules/') ? cursor.slice(0, cursor.lastIndexOf('/node_modules/')) : '') {
        if (packages.has((cursor ? cursor + '/' : '') + 'node_modules/' + name)) { found = true; break; }
        if (!cursor) break;
      }
      if (!found && !optional.has(name)) throw new Error(`桌面后台运行依赖闭包不完整：${name}`);
    }
  }
  for (const file of executables) {
    const bytes = await regularFile(directory, file);
    if (digest(bytes) !== receipt.files[file]) throw new Error(`桌面后台文件校验失败：${file}`);
    if (runtimeNativeFile(file, bytes, true)) native.add(file);
  }
  assertRuntimeTarget(receipt.target, nativeRequirement(native, executables), actualTarget);
  if (dependencies) assertRuntimeTarget(dependencies.target, nativeRequirement([...native].filter(file => file.startsWith('node_modules/')), executables), actualTarget);
  return { receipt: { ...receipt, dataVersion }, resources: declaredResources, pkg, dependencies, peers, requiredPeers };
}

/** Validate all bytes and dependency/platform metadata before any module can be loaded. */
export async function readDesktopExtension(directory: string, actualTarget?: RuntimeTarget): Promise<DesktopExtensionPublication> {
  return (await verify(resolve(directory), actualTarget)).receipt;
}
/** Read author-declared resources only after receipt and package bytes have been verified. */
export async function inspectDesktopExtension(directory: string, actualTarget?: RuntimeTarget): Promise<{receipt: DesktopExtensionPublication; resources?: string[]}> {
  const checked = await verify(resolve(directory), actualTarget);
  return { receipt: checked.receipt, ...(checked.resources === undefined ? {} : { resources: checked.resources }) };
}
/** Copy a validated publication into a fresh owned directory. Never install, build, or run hooks. */
export async function copyDesktopExtension(source: string, target: string, actualTarget?: RuntimeTarget): Promise<DesktopExtensionPublication> {
  // Installed generations contain only approved host peer links; copy none of those links.
  const checked = await verify(resolve(source), actualTarget, true);
  await emptyDirectory(target);
  for (const file of [DESKTOP_EXTENSION, ...Object.keys(checked.receipt.files)]) {
    const bytes = await regularFile(source, file);
    if (file !== DESKTOP_EXTENSION && digest(bytes) !== checked.receipt.files[file]) throw new Error(`桌面后台文件在复制前发生变化：${file}`);
    await write(target, file, bytes);
  }
  const copied = await verify(resolve(target), actualTarget);
  if (copied.receipt.integrity !== checked.receipt.integrity) throw new Error('桌面后台发布回执在复制期间发生变化');
  if (checked.dependencies) await restoreRuntimeDependencyModes(target, checked.dependencies);
  for (const file of checked.receipt.executables ?? []) await chmod(resolve(target, file), 0o755);
  return checked.receipt;
}

async function packageRoot(anchor: string, name: string): Promise<string> {
  // The public Worka contract follows the explicit host even when its distribution has another package name.
  if (name === '@realiz3r/worka') return realpath(dirname(anchor));
  const require = createRequire(anchor);
  for (let root = dirname(anchor); ; root = dirname(root)) {
    try { if (JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')).name === name) return realpath(root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (dirname(root) === root) break;
  }
  let entry: string;
  try { entry = require.resolve(name + '/package.json'); } catch { entry = require.resolve(name); }
  for (let root = dirname(entry); ; root = dirname(root)) {
    try { if (JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')).name === name) return realpath(root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (dirname(root) === root) throw new Error(`无法定位共享宿主依赖：${name}`);
  }
}
const peerBindings = new SerialLanes();
/** Also used on host restoration: payload bytes remain fixed; only declared peer links follow the active host. */
export function bindDesktopExtensionPeers(directory: string, hostAnchor: string, actualTarget?: RuntimeTarget): Promise<DesktopExtensionPublication> {
  return peerBindings.run(resolve(directory), () => bindPeers(directory, hostAnchor, actualTarget));
}
async function bindPeers(directory: string, hostAnchor: string, actualTarget?: RuntimeTarget): Promise<DesktopExtensionPublication> {
  const checked = await verify(resolve(directory), actualTarget, true), links = new Map<string, string>();
  if (checked.pkg.engines?.node && !satisfies(process.versions.node, checked.pkg.engines.node)) throw new Error('桌面后台需要不同的 Node 运行环境');
  for (const [name, ranges] of checked.peers) {
    let source: string;
    try { source = await packageRoot(resolve(hostAnchor), name); }
    catch (error) { if (!checked.requiredPeers.has(name) && (error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') continue; throw error; }
    const peer = JSON.parse(await readFile(resolve(source, 'package.json'), 'utf8'));
    if (name !== '@realiz3r/worka' && peer.name !== name || !ranges.every(range => satisfies(peer.version, range)))
      throw new DesktopExtensionCompatibilityError(checked.pkg.name, checked.pkg.version, name, String(peer.version), ranges);
    links.set(name, source);
  }
  // Resolve and check all peers first; a mismatch never partially switches a runtime.
  for (const name of checked.peers.keys()) {
    const destination = resolve(directory, 'node_modules', name);
    const current = await realpath(destination).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (current === links.get(name)) continue; // Repeated imports never unlink a live, correctly shared peer.
    await mkdir(dirname(destination), { recursive: true });
    await rm(destination, { force: true });
    if (links.has(name)) await symlink(links.get(name)!, destination, 'junction');
  }
  return checked.receipt;
}
/** Fixed content identity under the private data root; imports never consult author node_modules. */
export async function stageDesktopExtension(source: string, options: { dataRoot: string; hostAnchor: string; actualTarget?: RuntimeTarget }): Promise<DesktopExtensionPublication & { directory: string }> {
  // Reusing an installed generation retains only declared host peer links; they are rebound below.
  const receipt = (await verify(resolve(source), options.actualTarget, true)).receipt;
  const root = resolve(options.dataRoot, 'desktop-extensions');
  await mkdir(root, { recursive: true });
  if (!(await lstat(root)).isDirectory()) throw new Error('桌面后台运行目录不能包含符号链接');
  const directory = resolve(root, receipt.integrity);
  const existing = await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
  if (existing) {
    const checked = await verify(directory, options.actualTarget, true);
    if (checked.receipt.integrity !== receipt.integrity) throw new Error('固定桌面后台目录身份不匹配');
    const bound = await bindDesktopExtensionPeers(directory, options.hostAnchor, options.actualTarget);
    if (bound.integrity !== receipt.integrity) throw new Error('桌面后台发布回执在绑定依赖期间发生变化');
  } else {
    const staging = await mkdtemp(resolve(root, '.stage-'));
    try {
      const copied = await copyDesktopExtension(source, staging, options.actualTarget);
      if (copied.integrity !== receipt.integrity) throw new Error('桌面后台发布回执在暂存期间发生变化');
      const bound = await bindDesktopExtensionPeers(staging, options.hostAnchor, options.actualTarget);
      if (bound.integrity !== receipt.integrity) throw new Error('桌面后台发布回执在绑定依赖期间发生变化');
      try { await rename(staging, directory); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        const concurrent = await verify(directory, options.actualTarget, true);
        if (concurrent.receipt.integrity !== receipt.integrity) throw new Error('并发桌面后台目录身份不匹配');
        const bound = await bindDesktopExtensionPeers(directory, options.hostAnchor, options.actualTarget);
        if (bound.integrity !== receipt.integrity) throw new Error('桌面后台发布回执在绑定依赖期间发生变化');
        await rm(staging, { recursive: true, force: true });
      }
    } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
  }
  return { ...receipt, directory };
}
