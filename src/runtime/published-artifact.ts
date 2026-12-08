import { publishBusinessLock } from '../note-portable-lock';
import { SDK_DEPENDENCIES } from '../build-cache';
import { completePublicationSource, publicationMetafile } from '../publication-source-files';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile, lstat, rm } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { NOTE_CAPABILITY_ABI } from '@dsh-workbench/runtime/internal';
import { checkPublicationBytes, checkPublicationCount, copyPublication, publicationFile, publicationFileAliases, publishedDependencyFile, readNotePublication, type NotePublication } from '../note-publication';
import { authoredSourceReceipt, publicationHash, sourceReceiptCapabilities } from '../published-note-source';
import { isGitAttributes, isGitIgnore, protectPublicationTransport, publicationGitAttributes, publicationGitIgnore } from '../publication-transport';
import { assertRuntimeTarget, nativeRequirement, packageName, packageRuntimeTarget, parseRuntimeDependencies, restoreRuntimeDependencyModes, runtimeNativeFile, RUNTIME_DEPENDENCIES, type RuntimeDependencies, type RuntimeTarget } from './prebuilt-dependencies';
import { SOURCE_MAP_TEXT, stripCompilerPathComments, stripSourceMapComments } from './source-maps.mjs';
import {declaredHostRequirements, parseHostRequirements, assertInstalledHost, type HostRequirements, type InstalledHostCapabilities} from '../host-requirements';
import { assertPortableNoteSources, extractStaticNoteAssets } from '../portability-check';

export const PREBUILT = 'worka-prebuilt/';

/** Confirmed protocol or ABI version mismatch on an otherwise intact, untampered publication. */
export class PublishedCompatibilityError extends Error {
  readonly capabilityAbi?: number;
  readonly artifactSchemaVersion?: number;
  constructor(message: string, details?: { capabilityAbi?: number; artifactSchemaVersion?: number }) {
    super(message);
    this.name = 'PublishedCompatibilityError';
    this.capabilityAbi = details?.capabilityAbi;
    this.artifactSchemaVersion = details?.artifactSchemaVersion;
  }
}

export function isCompatibilityError(error: unknown): boolean {
  for (let cursor: unknown = error, depth = 0; cursor && depth < 6; depth++) {
    if (cursor instanceof PublishedCompatibilityError) return true;
    if (cursor instanceof Error && cursor.message.startsWith('Unsupported executable note contract ABI')) return true;
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return false;
}
interface Artifact {
  schemaVersion: 5;
  hostRequirements?: HostRequirements;
  runtimeDependencies?: typeof RUNTIME_DEPENDENCIES;
  capabilityAbi: number;
  sourceHash: string;
  files: Record<string, string>;
  viewEntry?: string;
  actionsEntry?: string;
}
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Finish distribution metadata before hashing; authored content and runnable output stay intact. */
export async function preparePublishedNote(active: string, target: string, definition?: NotePublication): Promise<string[]> {
  definition ??= await readNotePublication(active);
  // Imported prebuilt output may describe the previous source revision. A new
  // activated build publishes its own output, never the stale imported artifact.
  definition = await completePublicationSource(active, definition);
  await copyPublication(active, target, definition);
  if (definition.files.includes('package.json')) {
    const path = resolve(target, 'package.json'), manifest = JSON.parse(await readFile(path, 'utf8'));
    for (const field of ['dependencies', 'devDependencies']) {
      for (const name of Object.keys(SDK_DEPENDENCIES)) {
        if (typeof manifest[field]?.[name] === 'string' && manifest[field][name].startsWith('file:')) delete manifest[field][name];
      }
    }
    await writeFile(path, JSON.stringify(manifest, null, 2));
  }
  const receiptName = definition.files.find(path => publicationFileAliases(path, 'worka-source.json'));
  if (receiptName) {
    const path = resolve(target, receiptName), receipt = JSON.parse(await readFile(path, 'utf8'));
    sourceReceiptCapabilities(receipt);
    // Aliases remain authored bytes, but must satisfy the importer's receipt contract too.
    if (receiptName === 'worka-source.json') await writeFile(path, JSON.stringify(authoredSourceReceipt(receipt), null, 2));
  }
  const authoredTextFiles: Array<{ path: string; content: string }> = [];
  const declaredFileSet = new Set(definition.files);
  for (const file of definition.files) {
    if (file.startsWith(PREBUILT) || !/\.(?:[cm]?[jt]sx?|py|sh)$/.test(file)) continue;
    const text = await readFile(resolve(target, file), 'utf8').catch(() => undefined);
    if (text !== undefined) authoredTextFiles.push({ path: file, content: text });
  }
  assertPortableNoteSources(authoredTextFiles);
  for (const file of authoredTextFiles) {
    if (!/\.(?:[cm]?[jt]sx?)$/.test(file.path) || file.path === 'model.ts' || file.path.endsWith('.d.ts')) continue;
    for (const relAsset of extractStaticNoteAssets(file.content, file.path)) {
      if (!declaredFileSet.has(relAsset)) {
        throw new Error(`源码文件 ${file.path} 引用的包内资源 "${relAsset}" 未列入 worka-note.json 的 files 清单；请补充声明后重新打包。`);
      }
    }
  }
  return packagePublishedArtifact(active, target);
}

/** Every dependency file belongs to its nearest declared package, including nested installations. */
async function validateDependencies(metadata: RuntimeDependencies, files: Record<string, string>, read: (file: string) => Promise<Buffer>, native: Set<string>, actualTarget?: RuntimeTarget) {
  const packages = new Map(metadata.packages.map(pkg => [pkg.path, pkg]));
  const executables = new Set(metadata.executables);
  for (const file of executables) if (!Object.hasOwn(files, file)) throw new Error(`可执行运行依赖未被校验清单覆盖：${file}`);
  for (const name of metadata.roots) if (!packages.has('node_modules/' + name)) throw new Error(`运行依赖闭包缺少根包：${name}`);
  for (const file of Object.keys(files).filter(file => file.startsWith('node_modules/'))) {
    const parts = file.split('/'), index = parts.lastIndexOf('node_modules');
    const packagePath = parts.slice(0, index + (parts[index + 1]?.startsWith('@') ? 3 : 2)).join('/');
    if (!packages.has(packagePath) || file === packagePath) throw new Error(`运行依赖未在闭包中声明：${file}`);
  }
  for (const pkg of metadata.packages) {
    const file = pkg.path + '/package.json';
    if (!Object.hasOwn(files, file)) throw new Error(`运行依赖闭包不完整：${file}`);
    const manifest = JSON.parse((await read(file)).toString('utf8'));
    if (!manifest || manifest.name !== pkg.name || manifest.version !== pkg.version) throw new Error(`运行依赖包身份不匹配：${pkg.path}`);
    if (manifest.bin !== undefined) {
      if (typeof manifest.bin !== 'string' && (!manifest.bin || typeof manifest.bin !== 'object' || Array.isArray(manifest.bin))) throw new Error(`运行依赖执行文件声明无效：${pkg.path}`);
      for (const value of typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin)) {
        if (typeof value !== 'string') throw new Error(`运行依赖执行文件声明无效：${pkg.path}`);
        const bin = pkg.path + '/' + value.replace(/^(?:\.\/)+/, '');
        if (!publishedDependencyFile(PREBUILT + bin)) throw new Error(`运行依赖执行文件路径无效：${pkg.path}`);
        if (Object.hasOwn(files, bin)) executables.add(bin);
      }
    }
    if (packageRuntimeTarget(manifest) && !metadata.target) throw new Error(`运行依赖缺少目标平台：${pkg.path}`);
    for (const [field, actual] of [['os', metadata.target?.platform], ['cpu', metadata.target?.arch], ['libc', metadata.target?.libc]] as const) {
      const values = manifest[field];
      if (values === undefined) continue;
      if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) throw new Error(`运行依赖平台声明无效：${pkg.path}`);
      if (actual && (values.includes('!' + actual) || values.some(value => !value.startsWith('!')) && !values.includes(actual) && !values.includes('any')))
        throw new Error(`运行依赖与声明目标平台不匹配：${pkg.path}`);
    }
    const optional = new Set([...Object.keys(manifest.optionalDependencies ?? {}), ...Object.entries(manifest.peerDependenciesMeta ?? {}).filter(([name, value]) => !Object.hasOwn(manifest.dependencies ?? {}, name) && value && typeof value === 'object' && (value as {optional?: unknown}).optional === true).map(([name]) => name)]);
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies })) {
      if (!packageName(name)) throw new Error(`运行依赖包名称无效：${name}`);
      let found = false;
      for (let cursor = pkg.path; ; cursor = cursor.includes('/node_modules/') ? cursor.slice(0, cursor.lastIndexOf('/node_modules/')) : '') {
        if (packages.has((cursor ? cursor + '/' : '') + 'node_modules/' + name)) { found = true; break; }
        if (!cursor) break;
      }
      if (!found && !optional.has(name)) throw new Error(`运行依赖闭包不完整：${pkg.path} → ${name}`);
    }
  }
  for (const file of executables) {
    const bytes = await read(file);
    if (digest(bytes) !== files[file]) throw new Error(`预构建文件校验失败：${file}`);
    if (runtimeNativeFile(file, bytes, true)) native.add(file);
  }
  assertRuntimeTarget(metadata.target, nativeRequirement(native, executables), actualTarget);
}

/** Package only immutable compiler output, including its frozen runtime dependency closure. */
export async function packagePublishedArtifact(active: string, target: string): Promise<string[]> {
  const definition = await publishBusinessLock(active, target, await readNotePublication(target));
  definition.files = definition.files.filter(file => !file.startsWith(PREBUILT));
  definition.files = await protectPublicationTransport(target, definition.files);
  await writeFile(resolve(target, 'worka-note.json'), JSON.stringify(definition, null, 2));
  const output = resolve(active, 'output'), files: Record<string, string> = Object.create(null);
  let dependencies: RuntimeDependencies | undefined;
  const native = new Set<string>();
  try {
    const root = await lstat(output);
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('构建产物不能包含符号链接');
    try {
      const stat = await lstat(resolve(output, RUNTIME_DEPENDENCIES));
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('运行依赖清单必须是普通文件');
      dependencies = parseRuntimeDependencies(JSON.parse(await readFile(resolve(output, RUNTIME_DEPENDENCIES), 'utf8')));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('便笺缺少预构建产物，请先构建并激活再发布');
    throw error;
  }
  // Never retain stale files from an older package in the new immutable namespace.
  await rm(resolve(target, PREBUILT), { recursive: true, force: true });
  async function visit(directory: string, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + entry.name, dependency = name.startsWith('node_modules/');
      if (entry.isSymbolicLink()) throw new Error(`构建产物不能包含符号链接：${name}`);
      if (entry.isDirectory()) { await visit(resolve(directory, entry.name), name + '/'); continue; }
      if (!entry.isFile()) throw new Error(`构建产物必须是普通文件：${name}`);
      if (!dependency && (name === 'entry.tsx' || name.endsWith('.map') || publicationMetafile(name))) continue;
      if (dependency && name.endsWith('.map')) throw new Error(`运行依赖不能包含源码映射：${name}`);
      if (!publicationFile(name) && !(dependencies && publishedDependencyFile(PREBUILT + name))) throw new Error(`无效构建产物路径：${name}`);
      if (name === 'manifest.json') throw new Error('构建产物不能覆盖预构建清单');
      const original = await readFile(resolve(directory, entry.name));
      let bytes = isGitAttributes(name) ? publicationGitAttributes(original) : isGitIgnore(name) ? publicationGitIgnore(original) : original;
      if (dependency && runtimeNativeFile(name, bytes)) native.add(name);
      if (/\.(?:js|mjs|cjs|css)$/.test(name) && /sourceMappingURL=data:/.test(bytes.toString())) throw new Error('构建产物不能包含内联源码映射');
      // Finalize optional debug comments before hashing. Release staging must
      // preserve these immutable publication bytes rather than rewrite them.
      if (SOURCE_MAP_TEXT.test(name)) bytes = Buffer.from(stripCompilerPathComments(stripSourceMapComments(bytes.toString('utf8'), name), name));
      files[name] = digest(bytes);
      const destination = resolve(target, PREBUILT, name);
      await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, bytes);
    }
  }
  await visit(output);
  if (!files['index.html'] && !files['actions.mjs']) throw new Error('便笺缺少可运行的预构建产物');
  const prebuiltIgnorePath = resolve(target, PREBUILT, '.gitignore');
  const prebuiltIgnore = publicationGitIgnore(files['.gitignore'] ? await readFile(prebuiltIgnorePath) : undefined);
  await mkdir(resolve(target, PREBUILT), { recursive: true });
  await writeFile(prebuiltIgnorePath, prebuiltIgnore);
  files['.gitignore'] = digest(prebuiltIgnore);
  if (dependencies) await validateDependencies(dependencies, files, file => readFile(resolve(target, PREBUILT, file)), native);
  const sourceReceipt = definition.files.find(path => publicationFileAliases(path, 'worka-source.json'));
  const declared = sourceReceipt ? sourceReceiptCapabilities(JSON.parse(await readFile(resolve(target, sourceReceipt), 'utf8'))) : [];
  const hostRequirements = declaredHostRequirements(declared, definition.prerequisites?.map(item => item.name));
  const artifact: Artifact = { schemaVersion: 5, capabilityAbi: NOTE_CAPABILITY_ABI,
    ...(hostRequirements ? {hostRequirements} : {}),
    ...(dependencies ? { runtimeDependencies: RUNTIME_DEPENDENCIES } : {}), sourceHash: await publicationHash(target), files,
    ...(files['index.html'] ? { viewEntry: 'index.html' } : {}), ...(files['actions.mjs'] ? { actionsEntry: 'actions.mjs' } : {}) };
  const added = [...Object.keys(files).map(name => PREBUILT + name), PREBUILT + 'manifest.json'];
  await writeFile(resolve(target, PREBUILT, 'manifest.json'), JSON.stringify(artifact));
  await writeFile(resolve(target, 'worka-note.json'), JSON.stringify({ ...definition, files: [...definition.files, ...added] }, null, 2));
  await readPublishedArtifact(target);
  return ['worka-note.json', ...definition.files, ...added];
}

/** Imported publications must be runnable as shipped. Never install dependencies or compile to repair them. */
export async function readPublishedArtifact(source: string, actualTarget?: RuntimeTarget, options: { allowSourceChanges?: boolean; allowIncompatibleAbi?: boolean; host?: InstalledHostCapabilities; standaloneNote?: boolean } = {}): Promise<Artifact> {
  const definition = await readNotePublication(source);
  if (!definition.files.includes(PREBUILT + 'manifest.json')) throw new Error('此发布版本缺少预构建产物，请作者重新发布；导入不会安装依赖或编译');
  const inventory = new Set(['worka-note.json', ...definition.files]);
  if (options.standaloneNote) checkPublicationCount(inventory.size,[...inventory].filter(path => !path.startsWith(PREBUILT)).length);
  let total = 0;
  for (const file of inventory) {
    if (!publicationFile(file) && !publishedDependencyFile(file)) throw new Error(`发布文件不允许：${file}`);
    if (file.startsWith(PREBUILT)) continue;
    let path = source;
    for (const part of file.split('/')) {
      path = resolve(path, part);
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`发布文件不能包含符号链接：${file}`);
    }
    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`发布清单必须列出具体文件：${file}`);
    if (options.standaloneNote) checkPublicationBytes(info.size,total += info.size,false);
  }
  const root = resolve(source, PREBUILT);
  if (!(await lstat(root)).isDirectory()) throw new Error('预构建目录不能包含符号链接');
  async function read(file: string, firstRead = false) {
    let path = root;
    for (const part of file.split('/')) {
      path = resolve(path, part);
      if ((await lstat(path)).isSymbolicLink()) throw new Error('预构建文件不能包含符号链接');
    }
    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`预构建清单必须列出普通文件：${file}`);
    if (firstRead && options.standaloneNote) checkPublicationBytes(info.size,total += info.size,publishedDependencyFile(PREBUILT + file));
    const bytes = await readFile(path);
    if (bytes.length !== info.size) throw new Error(`读取期间预构建文件已变化：${file}`);
    return bytes;
  }
  const artifact: Artifact = JSON.parse((await read('manifest.json',true)).toString('utf8'));
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)
    || artifact.runtimeDependencies !== undefined && artifact.runtimeDependencies !== RUNTIME_DEPENDENCIES)
    throw new Error('预构建产物协议不兼容，请更新 Worka 或重新发布便笺');
  const validSchemaVersion = typeof artifact.schemaVersion === 'number' && Number.isInteger(artifact.schemaVersion) && artifact.schemaVersion >= 1;
  const validCapabilityAbi = typeof artifact.capabilityAbi === 'number' && Number.isInteger(artifact.capabilityAbi) && artifact.capabilityAbi >= 1;
  if (!validSchemaVersion || !validCapabilityAbi)
    throw new Error('预构建产物协议不兼容，请更新 Worka 或重新发布便笺');
  if (typeof artifact.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.sourceHash)) throw new Error('无效发布源码指纹');
  if (!artifact.files || typeof artifact.files !== 'object' || Array.isArray(artifact.files)) throw new Error('无效预构建文件清单');
  const declared = new Set(definition.files), bytes = new Map<string, Buffer>();
  const native = new Set<string>();
  for (const [file, hash] of Object.entries(artifact.files)) {
    if ((!publicationFile(file) && !(artifact.runtimeDependencies && publishedDependencyFile(PREBUILT + file)))
      || file === 'manifest.json' || !declared.has(PREBUILT + file)) throw new Error('预构建文件未在发布清单中声明');
    const content = await read(file,true);
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || digest(content) !== hash) throw new Error(`预构建文件校验失败：${file}`);
    if (file.startsWith('node_modules/') && runtimeNativeFile(file, content)) native.add(file);
    // Only package identities and the closure receipt need to remain in memory.
    if (file === RUNTIME_DEPENDENCIES || file.startsWith('node_modules/') && file.endsWith('/package.json')) bytes.set(file, content);
  }
  for (const file of definition.files) if (file.startsWith(PREBUILT) && file !== PREBUILT + 'manifest.json' && !Object.hasOwn(artifact.files, file.slice(PREBUILT.length)))
    throw new Error(`预构建文件未被校验清单覆盖：${file}`);
  // Extra on-disk files can alter Node resolution even if the publication manifest omits them.
  async function inspect(directory: string, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = prefix + entry.name;
      if (entry.isDirectory()) await inspect(resolve(directory, entry.name), file + '/');
      else if (!entry.isFile() || file !== 'manifest.json' && !Object.hasOwn(artifact.files, file)) throw new Error(`预构建目录包含未校验文件或符号链接：${file}`);
    }
  }
  await inspect(root);
  if (!options.allowIncompatibleAbi && (artifact.schemaVersion !== 5 || artifact.capabilityAbi !== NOTE_CAPABILITY_ABI)) {
    throw new PublishedCompatibilityError('预构建产物协议不兼容，请更新 Worka 或重新发布便笺', {
      capabilityAbi: artifact.capabilityAbi,
      artifactSchemaVersion: artifact.schemaVersion,
    });
  }
  if (artifact.hostRequirements !== undefined) artifact.hostRequirements = parseHostRequirements(artifact.hostRequirements);
  const sourceReceipt = definition.files.find(path => publicationFileAliases(path, 'worka-source.json'));
  const sourceCapabilities = sourceReceipt ? sourceReceiptCapabilities(JSON.parse(await readFile(resolve(source, sourceReceipt), 'utf8'))) : [];
  const sourceHash = await publicationHash(source);
  const sourceChanged = options.allowSourceChanges === true && artifact.sourceHash !== sourceHash;
  // Source edits may be inspected before rebuilding; their declarations cannot
  // authorize existing output that will be discarded by the rebuild.
  if (!sourceChanged) {
    const required = declaredHostRequirements(sourceCapabilities, definition.prerequisites?.map(item => item.name));
    const signature = (value: HostRequirements | undefined) => JSON.stringify({
      capabilities: [...value?.capabilities ?? []].sort(), resources: [...value?.resources ?? []].sort(),
    });
    if (artifact.schemaVersion >= 5 && signature(required) !== signature(artifact.hostRequirements))
      throw new Error('发布包的必需 Worka 能力记录与源码声明不一致，请重新构建并发布');
    if (options.host) assertInstalledHost(required, options.host);
  }
  if (artifact.runtimeDependencies) {
    const receipt = bytes.get(RUNTIME_DEPENDENCIES);
    if (!receipt) throw new Error('预构建产物缺少运行依赖闭包清单');
    const metadata = parseRuntimeDependencies(JSON.parse(receipt.toString('utf8')));
    await validateDependencies(metadata, artifact.files, async file => bytes.get(file) ?? await read(file), native, actualTarget);
  } else if (Object.hasOwn(artifact.files, RUNTIME_DEPENDENCIES)) throw new Error('预构建产物缺少运行依赖闭包声明');
  for (const entry of [artifact.viewEntry, artifact.actionsEntry]) if (entry !== undefined && (typeof entry !== 'string' || !Object.hasOwn(artifact.files, entry) || entry.startsWith('node_modules/'))) throw new Error('预构建入口无效');
  if (!artifact.viewEntry && !artifact.actionsEntry) throw new Error('预构建入口缺失');
  // Update candidates may retain local author edits; all output/closure checks still run first.
  if (!options.allowSourceChanges && artifact.sourceHash !== sourceHash) throw new Error('发布源码与预构建产物不匹配，请重新构建并发布');
  return artifact;
}

/** One verified output path for imports, updates and official desktop packaging. */
export async function copyPublishedOutput(source: string, output: string, expected?: Artifact, actualTarget?: RuntimeTarget): Promise<Artifact> {
  const artifact = await readPublishedArtifact(source, actualTarget);
  if (expected && JSON.stringify(artifact) !== JSON.stringify(expected)) throw new Error('复制期间预构建产物已变化');
  if ((await readdir(output).catch(error => { if (error.code !== 'ENOENT') throw error; return []; })).length)
    throw new Error('预构建输出目录必须为空');
  for (const [file, hash] of Object.entries(artifact.files)) {
    const target = resolve(output, file);
    await mkdir(dirname(target), {recursive:true});
    await cp(resolve(source, PREBUILT, file), target, {mode:constants.COPYFILE_FICLONE});
    if (!(await lstat(target)).isFile() || digest(await readFile(target)) !== hash) throw new Error(`预构建文件校验失败：${file}`);
  }
  if (artifact.runtimeDependencies)
    await restoreRuntimeDependencyModes(output, parseRuntimeDependencies(JSON.parse(await readFile(resolve(output, RUNTIME_DEPENDENCIES), 'utf8'))));
  return artifact;
}
