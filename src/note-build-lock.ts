import { satisfies, valid, validRange } from 'semver';

type Manifest = Record<string, unknown>;
type ManagedNames = ReadonlySet<string> | Readonly<Record<string, string>>;
export interface NoteBuildLock extends Record<string, unknown> {
  lockfileVersion: 1 | 2;
  configVersion: 1;
  workspaces: Record<string, Manifest>;
  packages: Record<string, unknown[]>;
}

const groups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const object = (value: unknown): value is Manifest => value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(detail: string): never { throw new Error(`便笺 bun.lock 无法安全保留业务依赖：${detail}`); }
const managed = (names: ManagedNames, name: string) => 'has' in names && typeof names.has === 'function' ? names.has(name) : owns(names, name);

/** Bun's text lock is JSONC. Never evaluate an author-supplied lock as JavaScript. */
export function parseNoteBuildLock(text: string): NoteBuildLock {
  let clean = '', quoted = false, escaped = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const character = text[i]!;
    if (quoted) {
      clean += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') { quoted = true; clean += character; }
    else if (character === '/' && text[i + 1] === '/') {
      clean += ' ';
      while (i + 1 < text.length && !/[\r\n]/.test(text[i + 1]!)) i++;
    } else if (character === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) fail('JSONC 注释未结束');
      clean += ' '; i = end + 1;
    } else clean += character;
  }
  let json = ''; quoted = false; escaped = false;
  for (let i = 0; i < clean.length; i++) {
    const character = clean[i]!;
    if (quoted) {
      json += character;
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') { quoted = true; json += character; }
    else if (character === ',') {
      let next = i + 1, previous = i - 1;
      while (/\s/.test(clean[next] ?? '') && next < clean.length) next++;
      while (previous >= 0 && /\s/.test(clean[previous]!)) previous--;
      json += previous >= 0 && !/[\[{:;,]/.test(clean[previous]!) && /[}\]]/.test(clean[next] ?? '') ? ' ' : character;
    }
    else json += character;
  }
  let result: unknown;
  try { result = JSON.parse(json); }
  catch { fail('JSONC 格式无效，请修复作者锁文件后重试'); }
  assertLockShape(result);
  return result;
}

function assertLockShape(value: unknown): asserts value is NoteBuildLock {
  if (!object(value) || ![1, 2].includes(value.lockfileVersion as number) || value.configVersion !== 1) fail('仅支持 lockfileVersion=1/2、configVersion=1 的文本锁文件');
  if (!object(value.workspaces) || !object(value.workspaces[''])) fail('缺少根工作区的便笺锁记录');
  if (!object(value.packages)) fail('缺少 packages 对象');
  const names = new Set<string>();
  for (const [path, workspace] of Object.entries(value.workspaces)) {
    if (!object(workspace)) fail(`无效的工作区记录 ${path}`);
    if (path !== '') {
      localWorkspacePath(path);
      if (typeof workspace.name !== 'string' || packagePath(workspace.name).length !== 1 || names.has(workspace.name)) fail(`无效或重复的工作区名称 ${path}`);
      names.add(workspace.name);
    }
    for (const group of groups) declarations(workspace, group);
  }
  for (const [path, descriptor] of Object.entries(value.packages)) {
    packagePath(path);
    if (!Array.isArray(descriptor) || typeof descriptor[0] !== 'string') fail(`无效的包记录 ${path}`);
    const locator = descriptor[0] as string;
    const separator = locator.indexOf('@', 1);
    if (separator < 1) fail(`无效的包定位符 ${path}`);
    const resolution = locator.slice(separator + 1);
    if (resolution.startsWith('workspace:')) {
      const workspace = localWorkspacePath(resolution.slice('workspace:'.length));
      if (descriptor.length !== 1 || !owns(value.workspaces, workspace) || (value.workspaces[workspace] as Manifest).name !== locator.slice(0, separator)) fail(`工作区包 ${path} 缺少匹配的本地工作区记录`);
    } else if (resolution.startsWith('file:')) {
      if (descriptor.length !== 2 || !object(descriptor[1])) fail(`不支持的本地包锁记录 ${path}`);
    } else if (descriptor.length !== 4 || typeof descriptor[1] !== 'string' || !object(descriptor[2]) || typeof descriptor[3] !== 'string') fail(`不支持的包锁记录 ${path}`);
    const meta = metadata(descriptor, value as unknown as NoteBuildLock);
    for (const group of groups) declarations(meta, group);
    if (meta.optionalPeers !== undefined && (!Array.isArray(meta.optionalPeers) || meta.optionalPeers.some(name => typeof name !== 'string'))) fail(`无效的 optionalPeers：${path}`);
  }
  const linked = new Set(Object.values(value.packages).map(descriptor => workspacePath(descriptor as unknown[])).filter(path => path !== undefined));
  for (const path of Object.keys(value.workspaces)) if (path && !linked.has(path)) fail(`本地工作区 ${path} 缺少包解析记录`);
}

/** Bun uses npm overrides when present, otherwise Yarn resolutions. */
export function authorOverrides(manifest: Manifest): Manifest {
  const value = manifest.overrides !== undefined ? manifest.overrides : manifest.resolutions ?? {};
  if (!object(value)) fail('overrides / resolutions 必须是对象');
  return { ...value };
}

/** Compare author inputs rather than lock roots, which can omit peer declarations. */
export function sameBusinessDependencyInputs(before: Manifest, after: Manifest, managedNames: ManagedNames): boolean {
  return stable(businessDependencyInputs(before, managedNames)) === stable(businessDependencyInputs(after, managedNames));
}

/** Only resolution inputs, never scripts, registry configuration or other package metadata. */
export function businessDependencyInputs(manifest: Manifest, managedNames: ManagedNames): Manifest {
  return {
    ...Object.fromEntries(groups.map(group => [group, withoutManaged(declarations(manifest, group), managedNames)])),
    peerDependenciesMeta: withoutManaged(object(manifest.peerDependenciesMeta) ? manifest.peerDependenciesMeta : {}, managedNames),
    overrides: withoutManaged(authorOverrides(manifest), managedNames),
    ...Object.fromEntries(['patchedDependencies', 'catalog', 'catalogs', 'packageExtensions'].map(name => [name, manifest[name] ?? {}])),
    workspaces: manifest.workspaces ?? [],
  };
}

/** Project Bun's already-resolved graph; this neither resolves ranges nor reads installed packages. */
export function portableBusinessLock(lock: NoteBuildLock, authored: Manifest, managedNames: ManagedNames, options: { workspaces?: boolean } = {}): NoteBuildLock {
  assertLockShape(lock);
  const packages: NoteBuildLock['packages'] = Object.create(null), workspaces: NoteBuildLock['workspaces'] = Object.create(null);
  const root: Manifest = {};
  if (typeof authored.name === 'string') root.name = authored.name;
  for (const group of groups) {
    const entries = withoutManaged(declarations(authored, group), managedNames);
    if (Object.keys(entries).length) root[group] = entries;
  }
  workspaces[''] = root;
  const pending = options.workspaces === false ? edges(authored, true).map(edge => ({ parent: [] as string[], edge, path: undefined as string | undefined })) : initialEdges(lock, authored);
  for (let index = 0; index < pending.length; index++) {
    const { parent, edge, path: direct } = pending[index]!;
    if (managed(managedNames, edge.name)) continue;
    const path = direct ?? resolveEdge(lock, parent, edge.name);
    if (path === undefined) { if (!edge.optional) fail('发布业务依赖闭包不完整'); if (!edge.peer) fail('发布业务依赖闭包缺少可选依赖解析，请使用完整业务锁后重试'); continue; }
    if (owns(packages, path)) continue;
    const descriptor = lock.packages[path]!;
    packages[path] = descriptor;
    const workspace = workspacePath(descriptor);
    if (workspace !== undefined) workspaces[workspace] = lock.workspaces[workspace]!;
    for (const child of edges(metadata(descriptor, lock), workspace !== undefined)) pending.push({ parent: packagePath(path), edge: child, path: undefined });
  }
  const result: NoteBuildLock = { lockfileVersion: lock.lockfileVersion, configVersion: 1, workspaces, packages };
  const overrides = withoutManaged(authorOverrides(authored), managedNames);
  if (Object.keys(overrides).length) result.overrides = overrides;
  for (const name of ['patchedDependencies', 'catalog', 'catalogs', 'packageExtensions']) if (authored[name] !== undefined) result[name] = authored[name];
  assertBusinessLockComplete(result, authored, managedNames);
  return result;
}

/** Author dependency edits must update the author lock before host reconciliation. */
export function assertAuthorLock(manifest: Manifest, lock: NoteBuildLock, managedNames: ManagedNames): void {
  assertLockShape(lock);
  for (const group of groups) {
    const authored = withoutManaged(declarations(manifest, group), managedNames);
    const locked = withoutManaged(declarations(lock.workspaces['']!, group), managedNames);
    // Bun can omit the root peer declarations entirely. Their resolved graph
    // and compatibility are checked below; an explicit locked map must match.
    if (group === 'peerDependencies' && !owns(lock.workspaces['']!, group)) continue;
    if (stable(authored) !== stable(locked)) fail(`package.json 的 ${group} 与作者锁文件不一致，请先更新作者锁文件`);
  }
  const authoredOverrides = authorOverrides(manifest);
  const lockedOverrides = lock.overrides ?? {};
  if (!object(authoredOverrides) || !object(lockedOverrides)) fail('overrides 必须是对象');
  if (stable(withoutManaged(authoredOverrides, managedNames)) !== stable(withoutManaged(lockedOverrides, managedNames))) fail('package.json 的业务 overrides 与作者锁文件不一致');
  if (stable(manifest.patchedDependencies ?? {}) !== stable(lock.patchedDependencies ?? {})) fail('package.json 的 patchedDependencies 与作者锁文件不一致');
}

/** Check the original business closure before invoking any package resolver. */
export function assertBusinessLockComplete(lock: NoteBuildLock, authored: Manifest, managedNames: ManagedNames): void {
  assertAuthorLock(authored, lock, managedNames);
  const seen = new Set<string>();
  const pending = initialEdges(lock, authored);
  for (let index = 0; index < pending.length; index++) {
    const { parent, edge, path: directPath } = pending[index]!;
    // The old author lock need not contain this host's framework/SDK graph.
    if (managed(managedNames, edge.name)) {
      const spec = Object.getOwnPropertyDescriptor(managedNames, edge.name)?.value;
      if (parent.length && contractFacade(edge.name, spec)) {
        const source = directPath ?? resolveEdge(lock, parent, edge.name);
        assertContractFacadeSource(edge, spec, source === undefined ? undefined : lock.packages[source], true);
      }
      continue;
    }
    const path = directPath ?? resolveEdge(lock, parent, edge.name);
    if (path === undefined) {
      if (!edge.optional) fail(`作者锁文件缺少 ${label(parent, edge.name)}`);
      continue;
    }
    const descriptor = lock.packages[path]!;
    if (!parent.length && edge.peer) assertRootPeer(edge, descriptor, lock);
    if (seen.has(path)) continue;
    seen.add(path);
    for (const child of edges(metadata(descriptor, lock), workspacePath(descriptor) !== undefined)) pending.push({ parent: packagePath(path), edge: child });
  }
}

/** Host imports resolve from the root, independently of the business graph. */
export function assertHostDependencies(lock: NoteBuildLock, managedVersions: Readonly<Record<string, string>>, sdkVersions: Readonly<Record<string, string>> = {}): void {
  assertLockShape(lock);
  for (const [name, version] of Object.entries(managedVersions)) {
    assertManagedEdge({ name, spec: version, optional: false }, version, owns(lock.packages, name) ? lock.packages[name] : undefined, sdkVersions[name]);
  }
}

/**
 * Compare the resolved business graph, not physical lock paths: adding the host
 * tree may legitimately move an unchanged package between root and nested slots.
 * Call after script-free lock reconciliation, before installing or compiling.
 */
export function assertBusinessLockPreserved(before: NoteBuildLock, after: NoteBuildLock, authored: Manifest, managedVersions: Readonly<Record<string, string>>, sdkVersions: Readonly<Record<string, string>> = {}, options: { hasAuthorLock?: boolean } = {}): void {
  assertAuthorLock(authored, before, managedVersions);
  assertAuthorLock(authored, after, managedVersions);
  // Reusing only the effective lock is not evidence of an original author origin.
  const hasAuthorLock = options.hasAuthorLock ?? (before !== after);
  const workspaces = (lock: NoteBuildLock) => Object.fromEntries(Object.entries(lock.workspaces).filter(([path]) => path !== ''));
  if (stable(workspaces(before)) !== stable(workspaces(after))) fail('本地业务工作区的锁定名称、版本或依赖信息发生变化，请更新作者锁文件');
  const seen = new Set<string>();
  // The host owns SDK/base versions. Only constraints reached from a business
  // package bind here.
  const pending: Array<{ before: string[]; after: string[]; edge: Edge; beforePath?: string; afterPath?: string }> = initialEdges(before, authored).filter(item => !owns(managedVersions, item.edge.name)).map(item => ({
    before: item.parent, after: item.parent, edge: item.edge,
    ...(item.path ? { beforePath: item.path, afterPath: equivalentWorkspacePackage(before, after, item.path) } : {}),
  }));
  for (let index = 0; index < pending.length; index++) {
    const item = pending[index]!;
    const oldPath = item.beforePath ?? resolveEdge(before, item.before, item.edge.name);
    const newPath = item.beforePath ? item.afterPath : resolveEdge(after, item.after, item.edge.name);
    if (owns(managedVersions, item.edge.name)) {
      const spec = managedVersions[item.edge.name]!;
      if (contractFacade(item.edge.name, spec))
        assertContractFacadeSource(item.edge, spec, oldPath === undefined ? undefined : before.packages[oldPath], hasAuthorLock);
      assertManagedEdge(item.edge, managedVersions[item.edge.name]!, newPath === undefined ? undefined : after.packages[newPath], sdkVersions[item.edge.name]);
      continue;
    }
    if (oldPath === undefined) {
      if (!item.edge.optional) fail(`作者锁文件缺少 ${label(item.before, item.edge.name)}`);
      if (newPath !== undefined) fail(`可选业务依赖 ${label(item.before, item.edge.name)} 从未安装变为已安装`);
      continue;
    }
    if (newPath === undefined) fail(`业务依赖 ${label(item.before, item.edge.name)} 在宿主依赖调整后丢失`);
    const oldPackage = before.packages[oldPath]!;
    const newPackage = after.packages[newPath]!;
    if (!item.before.length && item.edge.peer) assertRootPeer(item.edge, oldPackage, before);
    if (stable(oldPackage) !== stable(registryResolution(oldPackage, newPackage))) fail(`业务依赖 ${label(item.before, item.edge.name)} 的锁定版本、来源、完整性或依赖信息发生变化`);
    const pair = JSON.stringify([oldPath, newPath]);
    if (seen.has(pair)) continue;
    seen.add(pair);
    for (const edge of edges(metadata(oldPackage, before), workspacePath(oldPackage) !== undefined)) pending.push({ before: packagePath(oldPath), after: packagePath(newPath), edge });
  }
}

interface Edge { name: string; spec: string; optional: boolean; peer?: boolean }
function assertRootPeer(edge: Edge, descriptor: unknown[], lock: NoteBuildLock): void {
  const workspace = workspacePath(descriptor);
  const resolution = workspace ? String(lock.workspaces[workspace]!.version ?? '') : (descriptor[0] as string).slice((descriptor[0] as string).indexOf('@', 1) + 1);
  if (validRange(edge.spec) && valid(resolution) && !satisfies(resolution, edge.spec)) fail(`作者 peerDependencies 的 ${edge.name}@${edge.spec} 与锁定版本 ${resolution} 不兼容`);
}
function edges(manifest: Manifest, root = false): Edge[] {
  const result = new Map<string, Edge>();
  const peers: Edge[] = [];
  const optionalPeers = new Set(Array.isArray(manifest.optionalPeers) ? manifest.optionalPeers as string[] : []);
  const peerMeta = object(manifest.peerDependenciesMeta) ? manifest.peerDependenciesMeta : {};
  for (const [name, value] of Object.entries(peerMeta)) if (object(value) && value.optional === true) optionalPeers.add(name);
  for (const group of groups) {
    if (!root && group === 'devDependencies') continue;
    for (const [name, spec] of Object.entries(declarations(manifest, group))) {
      const optional = group === 'optionalDependencies' || (group === 'peerDependencies' && optionalPeers.has(name));
      // Keep peer constraints separately even when the same name is also an
      // ordinary dependency. optionalDependencies supersede dependencies.
      if (group === 'peerDependencies') peers.push({ name, spec, optional, peer: true });
      else result.set(name, { name, spec, optional });
    }
  }
  return [...result.values(), ...peers];
}

// A subpath-only facade is not the Worka host package, even at the same version.
// Only explicit facade origins are interchangeable; semver proves no API parity.
const contractFacade = (name: string, spec: unknown): spec is string => name === '@realiz3r/worka' && typeof spec === 'string' && spec.startsWith('file:');
function assertContractFacadeSource(edge: Edge, spec: string, descriptor: unknown[] | undefined, hasAuthorLock: boolean): void {
  if (edge.peer) return; // A peer constrains compatibility, not package provenance.
  const explicit = normalizeFile(edge.spec) === normalizeFile(spec);
  const locator = descriptor?.[0];
  const locked = hasAuthorLock && typeof locator === 'string' && locator.startsWith(edge.name + '@')
    && normalizeFile(locator.slice(edge.name.length + 1)) === normalizeFile(spec);
  if (!locked && !(explicit && (!hasAuthorLock || descriptor === undefined))) fail(`完整 Worka 业务来源与纯契约 facade 不兼容：${edge.name}；请保留业务包来源，不能用同版本契约子路径替代`);
}

function assertManagedEdge(edge: Edge, version: string, descriptor: unknown[] | undefined, sdkVersion?: string): void {
  if (!descriptor) {
    if (edge.optional) return;
    fail(`宿主依赖 ${edge.name} 在调整后的锁文件中缺失`);
  }
  const locator = descriptor[0] as string;
  const separator = locator.indexOf('@', 1);
  const actualName = locator.slice(0, separator), actual = locator.slice(separator + 1);
  if (actualName !== edge.name) fail(`宿主依赖 ${edge.name} 不允许解析为其他包`);
  if (valid(version)) {
    if (actual !== version) fail(`宿主依赖 ${edge.name} 应为 ${version}，锁文件却解析为 ${actual}`);
    if (!validRange(edge.spec) || !satisfies(version, edge.spec)) fail(`业务依赖要求 ${edge.name}@${edge.spec}，与宿主 ${version} 不兼容`);
  } else if (version.startsWith('file:')) {
    if (normalizeFile(actual) !== normalizeFile(version)) fail(`宿主 SDK ${edge.name} 未解析到宿主提供的本地包`);
    // Bun stores no version in a file descriptor; use the shipped SDK manifest.
    if (/^(file|link|workspace):/.test(edge.spec) && normalizeFile(edge.spec) !== normalizeFile(version)) fail(`宿主 SDK ${edge.name} 的本地依赖路径不兼容`);
    if (!/^(file|link|workspace):/.test(edge.spec) && (!sdkVersion || !valid(sdkVersion) || !validRange(edge.spec) || !satisfies(sdkVersion, edge.spec))) fail(`业务依赖要求 SDK ${edge.name}@${edge.spec}，与宿主 ${sdkVersion ?? '未知版本'} 不兼容`);
  } else fail(`不支持的宿主依赖版本 ${edge.name}@${version}`);
}

function declarations(manifest: Manifest, group: string): Record<string, string> {
  const value = manifest[group];
  if (value === undefined) return {};
  if (!object(value) || Object.values(value).some(spec => typeof spec !== 'string')) fail(`${group} 必须是包名到版本字符串的对象`);
  for (const name of Object.keys(value)) if (packagePath(name).length !== 1) fail(`无效的依赖名称 ${name}`);
  return value as Record<string, string>;
}

function packagePath(path: string): string[] {
  const pieces = path.split('/'), names: string[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if (!piece || piece === '.' || piece === '..' || piece.includes('\\')) fail(`无效的包路径 ${path}`);
    if (piece.startsWith('@')) {
      const name = pieces[++i];
      if (piece.length === 1 || !name || name.startsWith('@') || name === '.' || name === '..' || name.includes('\\')) fail(`无效的作用域包路径 ${path}`);
      names.push(`${piece}/${name}`);
    } else names.push(piece);
  }
  return names;
}

function resolveEdge(lock: NoteBuildLock, parent: string[], name: string): string | undefined {
  for (let depth = parent.length; depth >= 0; depth--) {
    const path = [...parent.slice(0, depth), name].join('/');
    if (owns(lock.packages, path)) return path;
  }
  return undefined;
}
export function workspacePath(descriptor: unknown[]): string | undefined {
  const locator = descriptor[0] as string, resolution = locator.slice(locator.indexOf('@', 1) + 1);
  return resolution.startsWith('workspace:') ? resolution.slice('workspace:'.length) : undefined;
}
function localWorkspacePath(path: string): string {
  if (!path || path.startsWith('/') || /^[a-z]:/i.test(path) || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) fail(`工作区路径必须位于便笺源码内：${path}`);
  return path;
}
function metadata(descriptor: unknown[], lock: NoteBuildLock): Manifest {
  const workspace = workspacePath(descriptor);
  return workspace === undefined ? (object(descriptor[1]) ? descriptor[1] : descriptor[2]) as Manifest : lock.workspaces[workspace]!;
}
function initialEdges(lock: NoteBuildLock, authored: Manifest): Array<{ parent: string[]; edge: Edge; path?: string }> {
  const result: Array<{ parent: string[]; edge: Edge; path?: string }> = edges(authored, true).map(edge => ({ parent: [], edge }));
  // Bun installs every listed workspace, including packages not mentioned by
  // root dependencies. Preserve their development/optional/peer closure too.
  for (const [path, descriptor] of Object.entries(lock.packages)) {
    const workspace = workspacePath(descriptor);
    if (workspace === undefined) continue;
    result.push({ parent: [], edge: { name: packagePath(path).at(-1)!, spec: `workspace:${workspace}`, optional: false }, path });
  }
  return result;
}
function equivalentWorkspacePackage(before: NoteBuildLock, after: NoteBuildLock, path: string): string | undefined {
  const descriptor = before.packages[path]!;
  if (after.packages[path]?.[0] === descriptor[0]) return path;
  const name = packagePath(path).at(-1);
  return Object.keys(after.packages).find(candidate => packagePath(candidate).at(-1) === name && after.packages[candidate]![0] === descriptor[0]);
}
function withoutManaged(value: Manifest, names: ManagedNames): Manifest { return Object.fromEntries(Object.entries(value).filter(([name]) => !managed(names, name))); }
function normalizeFile(value: string): string { return value.replace(/^file:\.\//, 'file:'); }
function label(parent: string[], name: string): string { return [...parent, name].join(' → '); }
/** An empty registry locator follows the owner's registry; a verified archive stays the same artifact. */
function registryResolution(before: unknown[], after: unknown[]): unknown[] {
  if (before[1] !== '' || typeof after[1] !== 'string' || before[3] !== after[3]) return after;
  const locator = String(before[0]), version = locator.slice(locator.indexOf('@', 1) + 1);
  const integrity = typeof before[3] === 'string' && /^sha(256|384|512)-([A-Za-z0-9+/]+={0,2})$/.exec(before[3]);
  if (!valid(version) || !integrity || Buffer.from(integrity[2]!, 'base64').length !== Number(integrity[1]) / 8) return after;
  try {
    const url = new URL(after[1]);
    if (url.protocol !== 'https:' || url.username || url.password) return after;
    return [after[0], '', ...after.slice(2)];
  } catch { return after; }
}
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, item) => object(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
