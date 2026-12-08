import type { Context, Fiber } from '@deepseek-ai/cordis';
import type { Entry, Loader } from '@deepseek-ai/cordis-plugin-loader';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { writeFileAtomic } from './atomic-file';
import { SerialLanes } from './execution/serial-lanes';
import { lt, satisfies, valid, validRange } from 'semver';
import { bindDesktopExtensionPeers, readDesktopExtension, snapshotInstalledDesktopExtension, stageDesktopExtension } from './desktop-extension-publication';
import { isolatedEntryRecord, type IsolatedPluginHandle, type IsolatedPluginRunner } from './provider-process';
import { CloudControlError } from './cloud-control';

// Cordis declares a const enum, so these ABI values have no JavaScript export.
const FiberState = { PENDING: 0, LOADING: 1, ACTIVE: 2, UNLOADING: 5 } as const;
const unsettled: readonly number[] = [FiberState.PENDING, FiberState.LOADING, FiberState.UNLOADING];
class NativeEntryChangedError extends Error {}

export interface PluginReloadInput {
  dataRoot: string;
  packageName: string;
  directory: string;
  previousDirectory: string;
  entryIds: string[];
  capabilities: string[];
  previousCapabilities: string[];
  /** Only the explicit user reload flow may replace a desktop-owned publication. */
  ownedInstallation?: { entry: string; integrity: string; hostAnchor: string };
}
export interface PluginReloadHooks {
  retire(names: readonly string[]): Promise<void>;
  beginReload?(names: readonly string[]): () => void;
  has(name: string): boolean;
  /** Actual registration generation, supplied by the extension host rather than package metadata. */
  owner?(name: string): object | undefined;
  prepare?(directory: string): Promise<void>;
  /** Validate immutable bytes and bind host peers before any module import. */
  validateInstallation?(receipt: PluginInstallation): Promise<void>;
  /** Local deployment configuration is injected at activation, never copied into a package receipt. */
  configuration?(packageName: string): unknown;
}
export interface PluginInstallInput {
  dataRoot: string;
  packageName: string;
  directory: string;
  /** Built entry relative to the independently validated, immutable package. */
  entry: string;
  capabilities: string[];
  integrity: string;
  ownerId: string;
  provider?: {
    version: string;
    /** Omitted only for a verified provider shipped with this Worka distribution. */
    source?: string;
    dataVersion: number;
    claim: ProviderClaim;
  };
}
export interface ProviderClaim { ownerId: string; activation: string; range: string }
export interface PluginGeneration {
  directory: string;
  entry: string;
  capabilities: string[];
  integrity: string;
}
export interface ProviderGeneration extends PluginGeneration {
  version: string;
  source?: string;
  dataVersion: number;
}
export interface InstalledProvider {
  version: string;
  source?: string;
  dataVersion: number;
  claims: ProviderClaim[];
  previous?: ProviderGeneration;
  /** Current remains the last committed generation until activation succeeds. */
  pending?: { kind: 'install' | 'upgrade'; target: ProviderGeneration };
}
export type PluginBuiltInstallInput = Pick<PluginReloadInput, 'dataRoot' | 'packageName' | 'directory' | 'capabilities'>;
export interface PluginInstallation {
  packageName: string;
  directory: string;
  entry: string;
  capabilities: string[];
  integrity: string;
  entryId: string;
  owners: string[];
  provider?: InstalledProvider;
  /** Last committed installation generation; provider history remains owned by provider claims. */
  previous?: PluginGeneration;
  /** A profile-owned DSH entry keeps its configuration and an immutable recovery generation. */
  native?: { originalName: string; baseUrl: string; optionId: string; baseline: PluginGeneration };
}
interface SavedEntry { id: string; baseUrl: string; original: string; current: string; previous: string }
interface Replacement { packageName: string; capabilities: string[]; previousCapabilities: string[]; entries: SavedEntry[]; managed?: boolean; directory: string; previousDirectory?: string }
interface Replacements { schemaVersion: 1; plugins: Replacement[]; installations?: PluginInstallation[] }

const capabilityNames = (value: unknown): value is string[] => Array.isArray(value) && value.every(name => typeof name === 'string' && /^[a-z][a-z0-9-]*$/.test(name));
const providerVersion = (value: any) => value && typeof value.version === 'string' && !!valid(value.version)
  && Number.isSafeInteger(value.dataVersion) && value.dataVersion >= 1 && (value.source === undefined || typeof value.source === 'string' && !!value.source);
const pluginGeneration = (value: any): value is PluginGeneration => value
  && typeof value.directory === 'string' && isAbsolute(value.directory) && typeof value.entry === 'string' && !!value.entry
  && !isAbsolute(value.entry) && !value.entry.split(/[\\/]/).includes('..') && capabilityNames(value.capabilities)
  && typeof value.integrity === 'string' && !!value.integrity;
const providerGeneration = (value: any): value is ProviderGeneration => !!providerVersion(value) && pluginGeneration(value);
const providerClaim = (value: any): value is ProviderClaim => value && typeof value.ownerId === 'string' && !!value.ownerId
  && typeof value.activation === 'string' && !!value.activation && typeof value.range === 'string' && !!validRange(value.range);
const nativeOwner = (entryId: string) => `native:${entryId}`;
function nativeInstallation(value: PluginInstallation) {
  const binding = value.native;
  return binding === undefined || !value.provider && binding && typeof binding.originalName === 'string' && !!binding.originalName
    && typeof binding.baseUrl === 'string' && !!binding.baseUrl && typeof binding.optionId === 'string' && !!binding.optionId && pluginGeneration(binding.baseline)
    && value.owners.includes(nativeOwner(value.entryId));
}
function installedProvider(value: InstalledProvider | undefined, owners: string[]) {
  return value === undefined || providerVersion(value) && Array.isArray(value.claims)
    && value.claims.every(claim => providerClaim(claim) && owners.includes(claim.ownerId))
    && new Set(value.claims.map(claim => JSON.stringify([claim.ownerId, claim.activation]))).size === value.claims.length
    && (value.previous === undefined || providerGeneration(value.previous))
    && (value.pending === undefined || ['install', 'upgrade'].includes(value.pending.kind) && providerGeneration(value.pending.target));
}

/** Native loader ownership stays in DSH; only successful entry overrides are durable. */
export class PluginReload {
  private readonly lanes = new SerialLanes();
  private closed = false;
  private paused = false;
  private stopRestore?: () => void;
  private readonly managed = new Set<string>();
  private readonly nativeGenerations = new WeakMap<Entry, { filename: string; originalName: string; fiber: Fiber | undefined }>();
  private stopOwnedRestore?: () => void;
  private pendingOwnedRestoreCount = 0;
  private pendingEntryRestoreCount = 0;
  private readonly stopping = new AbortController();
  /** Failed cleanup cannot be followed by a second instance in this host. */
  private readonly quarantined = new Map<string, readonly string[]>();
  private readonly isolatedHandles = new Map<string, IsolatedPluginHandle>();
  constructor(private readonly ctx: Context, private readonly isolatedRunner?: IsolatedPluginRunner) {}
  pause(): void {
    this.paused = true;
    this.isolatedRunner?.pause?.();
  }
  resume(): void {
    this.paused = false;
    this.isolatedRunner?.resume?.();
  }
  isIdle(): boolean {
    const runnerIdle = this.isolatedRunner?.isIdle
      ? this.isolatedRunner.isIdle()
      : (this.isolatedRunner?.active?.size ?? 0) === 0;
    return !this.lanes.has('reload')
      && this.pendingOwnedRestoreCount === 0
      && this.pendingEntryRestoreCount === 0
      && this.isolatedHandles.size === 0
      && this.managed.size === 0
      && this.quarantined.size === 0
      && runnerIdle;
  }
  isolatedEntries() {
    return [...this.isolatedHandles.values()].map(isolatedEntryRecord);
  }
  private loader(): Loader {
    const loader = this.ctx.get('loader') as Loader | undefined;
    if (!loader) throw new Error('当前宿主没有原生插件加载器');
    return loader;
  }
  private filename(dataRoot: string) { return resolve(dataRoot, 'updates/plugin-runtime.json'); }
  private async read(dataRoot: string): Promise<Replacements> {
    try {
      const saved = JSON.parse(await readFile(this.filename(dataRoot), 'utf8'));
      if (saved.schemaVersion !== 1 || !Array.isArray(saved.plugins)) throw new Error('无效的插件运行版本记录');
      if (saved.plugins.some((row: Replacement) => !row || typeof row.directory !== 'string' || !isAbsolute(row.directory)
        || !Array.isArray(row.entries) || row.entries.some(entry => !entry || typeof entry.current !== 'string' || typeof entry.previous !== 'string')
        || (row.previousDirectory !== undefined && (typeof row.previousDirectory !== 'string' || !isAbsolute(row.previousDirectory)))
        || (row.entries.some(entry => entry.current !== entry.previous) && !row.previousDirectory)))
        throw new Error('无效的插件运行版本记录');
      if (saved.installations !== undefined && (!Array.isArray(saved.installations) || saved.installations.some((row: PluginInstallation) =>
        !row || typeof row.packageName !== 'string' || !row.packageName || typeof row.directory !== 'string' || !isAbsolute(row.directory)
        || typeof row.entry !== 'string' || !row.entry || isAbsolute(row.entry) || row.entry.split(/[\\/]/).includes('..')
        || typeof row.integrity !== 'string' || !row.integrity || typeof row.entryId !== 'string' || !row.entryId
        || !row.native && !row.entryId.startsWith('worka-owned-')
        || !Array.isArray(row.capabilities) || row.capabilities.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name))
        || !Array.isArray(row.owners) || !row.owners.length || row.owners.some(owner => typeof owner !== 'string' || !owner)
        || !installedProvider(row.provider, row.owners) || !nativeInstallation(row)
        || row.previous !== undefined && (row.provider !== undefined || !pluginGeneration(row.previous)))))
        throw new Error('无效的桌面后台安装记录');
      return saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, plugins: [] };
      throw error;
    }
  }
  private async save(dataRoot: string, record: Replacement) {
    const saved = await this.read(dataRoot);
    saved.plugins = [...saved.plugins.filter(plugin => plugin.packageName !== record.packageName), record];
    await this.write(dataRoot, saved);
  }
  private async write(dataRoot: string, saved: Replacements) {
    await mkdir(dirname(this.filename(dataRoot)), { recursive: true });
    await writeFileAtomic(this.filename(dataRoot), JSON.stringify(saved), { mode: 0o600 });
  }
  /** Receipts describe package ownership; native activation is verified separately. */
  async installed(dataRoot: string, ownerId?: string): Promise<PluginInstallation[]> {
    return (await this.read(dataRoot)).installations?.filter(row => row.provider?.pending?.kind !== 'install' && (ownerId === undefined || row.owners.includes(ownerId))) ?? [];
  }
  async managedPlugins(dataRoot: string): Promise<Array<{ packageName: string; directory: string; entry: string; capabilities: string[] }>> {
    const saved = await this.read(dataRoot);
    const out: Array<{ packageName: string; directory: string; entry: string; capabilities: string[] }> = [];
    for (const row of saved.plugins) {
      if (!row.managed || !row.entries.length || !row.capabilities.length) continue;
      const entry = relative(row.directory, row.entries[0]!.current).split(sep).join('/');
      if (!entry || entry === '..' || entry.startsWith('../') || isAbsolute(entry)) continue;
      out.push({ packageName: row.packageName, directory: row.directory, entry, capabilities: [...row.capabilities] });
    }
    return out;
  }
  /** Discovery projects the loaded generation while the profile keeps its configured module name. */
  runtimeEntryName(entryId: string): string | undefined {
    const entry = [...this.loader().entries()].find(row => row.id === entryId);
    const generation = entry && this.nativeGenerations.get(entry);
    return entry && generation && generation.fiber === entry.fiber && generation.originalName === entry.options.name && !entry.disabled ? generation.filename : undefined;
  }
  private async ownedPath(directory: string, entry: string) {
    const root = await realpath(directory), filename = await realpath(resolve(root, entry));
    const suffix = relative(root, filename);
    if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw new Error('后台入口不在固定制品目录中');
    return { directory: root, entry: suffix.split(sep).join('/'), filename };
  }
  private isolatedSyntheticEntries = new Map<string, Entry>();
  private makeIsolatedEntry(handle: IsolatedPluginHandle, capabilities: readonly string[], config?: unknown): Entry {
    const id = handle.id;
    let activeHandle: IsolatedPluginHandle | undefined = handle;
    const baseUrl = pathToFileURL(resolve(handle.directory, 'package.json')).href;
    const activeFiber = { state: FiberState.ACTIVE, await: async () => {} } as unknown as Fiber;
    const synthetic = {
      id,
      disabled: false,
      options: { id, name: handle.filename, group: false, disabled: false },
      ctx: { baseUrl },
      fiber: activeFiber,
      parent: {
        remove: (targetId: string) => {
          if (targetId !== id) return;
          const current = this.isolatedHandles.get(id) ?? activeHandle;
          activeHandle = undefined;
          this.isolatedHandles.delete(id);
          this.isolatedSyntheticEntries.delete(id);
          if (current) void current.close().catch(() => {});
        },
        tree: {
          remove: (targetId: string) => { synthetic.parent.remove(targetId); },
          import: async () => {},
        },
      },
      init: async () => {
        const nextFilename = synthetic.options.name;
        const nextDir = dirname(nextFilename);
        let pkgDir = nextDir;
        while (dirname(pkgDir) !== pkgDir) {
          try { await readFile(resolve(pkgDir, 'package.json'), 'utf8'); break; } catch { pkgDir = dirname(pkgDir); }
        }
        const mounted = await this.isolatedRunner!.mount({
          id,
          packageName: handle.packageName,
          directory: pkgDir,
          filename: nextFilename,
          capabilities,
          config,
        });
        activeHandle = mounted;
        this.isolatedHandles.set(id, mounted);
        synthetic.ctx.baseUrl = pathToFileURL(resolve(mounted.directory, 'package.json')).href;
        synthetic.fiber = activeFiber;
      },
    } as unknown as Entry;
    this.isolatedHandles.set(id, handle);
    this.isolatedSyntheticEntries.set(id, synthetic);
    return synthetic;
  }
  private ownedEntry(record: PluginInstallation) {
    const entry = [...this.loader().entries()].find(entry => entry.id === record.entryId);
    if (record.native) {
      if (!entry) return undefined;
      if (entry.options.id !== record.native.optionId || entry.ctx.baseUrl !== record.native.baseUrl || entry.options.group || entry.disabled
        || ![record.native.originalName, resolve(record.directory, record.entry)].includes(entry.options.name))
        throw new Error(`原生后台入口已被其他配置修改：${record.packageName}`);
      return entry;
    }
    // Cordis services (including their ctx) are caller-bound proxies; the root EntryGroup is stable.
    if (entry && (entry.parent !== this.loader().root || entry.id !== entry.options.id || entry.options.name !== resolve(record.directory, record.entry)
      || entry.options.group || entry.disabled)) throw new Error(`桌面后台原生入口已被其他配置修改：${record.packageName}`);
    if (entry) return entry;
    const isolated = this.isolatedSyntheticEntries.get(record.entryId);
    if (isolated && isolated.options.name !== resolve(record.directory, record.entry))
      throw new Error(`桌面后台隔离入口已被其他配置修改：${record.packageName}`);
    return isolated;
  }
  private async assertNewInstallation(record: PluginInstallation, saved: Replacements, hooks: PluginReloadHooks) {
    this.assertNotQuarantined(record);
    if (record.capabilities.some(name => hooks.has(name))) throw new Error('后台能力名称与已运行插件冲突');
    if (saved.plugins.some(row => row.packageName === record.packageName)
      || (saved.installations ?? []).some(row => row.packageName !== record.packageName && row.capabilities.some(name => record.capabilities.includes(name))))
      throw new Error('后台包或能力与已有安装记录冲突');
    for (const entry of this.loader().entries()) {
      if (entry.id === record.entryId || entry.options.name === record.packageName || entry.options.name.startsWith(record.packageName + '/'))
        throw new Error(`后台插件已有非本次安装拥有的原生入口：${record.packageName}`);
      if (entry.options.group) continue;
      const found = await this.nativePackage(entry);
      if (found?.manifest.name === record.packageName)
        throw new Error(`后台插件已有非本次安装拥有的原生入口：${record.packageName}`);
    }
  }
  private assertNotQuarantined(record: PluginInstallation) {
    for (const [name, capabilities] of this.quarantined) {
      if (name === record.packageName || capabilities.some(capability => record.capabilities.includes(capability)))
        throw new Error(`后台资源清理未完成，请先重启宿主：${name}`);
    }
  }
  private ownsRegistration(fiber: Fiber | undefined, owner: object | undefined): boolean {
    const visited = new Set<object>();
    for (let current = owner as Fiber | undefined; current && !visited.has(current); current = current.parent?.fiber) {
      if (current === fiber) return true;
      visited.add(current);
    }
    return false;
  }
  private assertNativeOwnership(entry: Entry, capabilities: readonly string[], hooks: PluginReloadHooks) {
    if (!hooks.owner) throw new Error('原生后台复用需要实际能力注册所有权');
    const foreign = capabilities.filter(name => !this.ownsRegistration(entry.fiber, hooks.owner!(name)));
    if (foreign.length) throw new Error(`后台能力不属于对应原生入口：${foreign.join('、')}`);
  }
  private async nativePackage(entry: Entry) {
    let filename: string;
    try { filename = await realpath(entry.options.name.startsWith('file:') ? fileURLToPath(entry.options.name) : createRequire(entry.ctx.baseUrl!).resolve(entry.options.name)); }
    catch { return undefined; }
    for (let directory = dirname(filename); ; directory = dirname(directory)) {
      try {
        const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
        return { directory: await realpath(directory), filename, manifest };
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (dirname(directory) === directory) return undefined;
    }
  }
  /** A desktop may select different bytes for the same native package, but never create a second owner. */
  private async adoptNative(dataRoot: string, saved: Replacements, target: PluginInstallation, hooks: PluginReloadHooks, signal: AbortSignal) {
    if (target.provider) return undefined;
    const matches = [];
    for (const entry of this.loader().entries()) {
      if (entry.options.group) continue;
      const publication = await this.nativePackage(entry);
      if (publication?.manifest.name === target.packageName) matches.push({ entry, ...publication });
      else if (entry.options.name === target.packageName || entry.options.name.startsWith(target.packageName + '/'))
        throw new Error(`无法核对原生后台的实际软件包：${target.packageName}`);
    }
    if (!matches.length) return undefined;
    if (matches.length !== 1) throw new Error(`后台插件存在多个原生入口，不能接管：${target.packageName}`);
    const { entry, directory, filename, manifest } = matches[0]!;
    if (entry.disabled || entry.fiber?.state !== FiberState.ACTIVE || !entry.ctx.baseUrl)
      throw new Error(`原生后台入口尚未启用或就绪：${target.packageName}`);
    this.assertNotQuarantined(target);
    if (saved.plugins.some(row => row.packageName === target.packageName)
      || (saved.installations ?? []).some(row => row.capabilities.some(name => target.capabilities.includes(name))))
      throw new Error('后台包或能力与已有安装记录冲突');
    this.assertIsolated([entry]);
    const originalName = entry.options.name, baseUrl = entry.ctx.baseUrl!, optionId = entry.options.id, originalFiber = entry.fiber;
    const unchanged = () => [...this.loader().entries()].includes(entry) && entry.options.name === originalName && entry.options.id === optionId
      && entry.ctx.baseUrl === baseUrl && entry.fiber === originalFiber && entry.fiber?.state === FiberState.ACTIVE;
    const relativeEntry = relative(directory, filename).split(sep).join('/');
    const authored = await readFile(resolve(directory, 'worka.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    const spec = authored === undefined
      ? await readDesktopExtension(directory).then(receipt => {
        if (receipt.entry !== relativeEntry || receipt.version !== manifest.version || receipt.dataVersion !== (manifest.worka?.dataVersion ?? 1))
          throw new Error('原生后台入口与已发布制品不一致');
        return { backend: { packageName: receipt.packageName }, capabilities: receipt.capabilities };
      })
      : JSON.parse(authored);
    if (spec.backend?.packageName !== undefined && spec.backend.packageName !== target.packageName
      || !capabilityNames(spec.capabilities) || !spec.capabilities.length
      || new Set(spec.capabilities).size !== spec.capabilities.length
      || JSON.stringify([...spec.capabilities].sort()) !== JSON.stringify(target.capabilities))
      throw new Error('原生后台需要完整且一致的包身份和能力声明');
    this.verify([entry], target.capabilities, hooks);
    this.assertNativeOwnership(entry, target.capabilities, hooks);
    const incoming = await bindDesktopExtensionPeers(target.directory, resolve(import.meta.dirname, '../package.json'));
    if (incoming.packageName !== target.packageName || incoming.entry !== target.entry || incoming.integrity !== target.integrity
      || JSON.stringify([...incoming.capabilities].sort()) !== JSON.stringify(target.capabilities))
      throw new Error('桌面后台安装信息与固定制品不一致');
    if (!valid(manifest.version) || lt(incoming.version, manifest.version)) throw new Error('原生后台不能通过导入隐式降级');
    if ((manifest.worka?.dataVersion ?? 1) !== incoming.dataVersion)
      throw new Error('原生后台数据版本变化，需要显式迁移');
    const stagingRoot = resolve(dataRoot, 'desktop-native-baselines');
    await mkdir(stagingRoot, { recursive: true });
    const staging = await mkdtemp(resolve(stagingRoot, '.stage-'));
    let baseline;
    try {
      await snapshotInstalledDesktopExtension(directory, staging, { entry: relativeEntry, capabilities: [...spec.capabilities].sort() });
      baseline = await stageDesktopExtension(staging, { dataRoot, hostAnchor: resolve(import.meta.dirname, '../package.json') });
    } finally { await rm(staging, { recursive: true, force: true }); }
    signal.throwIfAborted();
    if (baseline.version !== manifest.version || baseline.dataVersion !== (manifest.worka?.dataVersion ?? 1))
      throw new Error('原生后台的软件包元数据在准备期间发生变化');
    // Disk metadata and loader identity must still describe the generation about to be retired.
    if (!unchanged()) throw new NativeEntryChangedError('原生后台在准备期间发生变化');
    const original: PluginInstallation = { packageName: target.packageName, directory: baseline.directory, entry: baseline.entry,
      capabilities: [...baseline.capabilities].sort(), integrity: baseline.integrity, entryId: entry.id, owners: [nativeOwner(entry.id)],
      native: { originalName, baseUrl, optionId, baseline: { directory: baseline.directory, entry: baseline.entry, capabilities: [...baseline.capabilities].sort(), integrity: baseline.integrity } } };
    await hooks.validateInstallation?.(original);
    await hooks.validateInstallation?.(target);
    if (!unchanged()) throw new NativeEntryChangedError('原生后台在校验期间发生变化');
    (saved.installations ??= []).push(original);
    // A crash before candidate commit restores these baseline bytes and the original profile ownership.
    await this.write(dataRoot, saved);
    if (!unchanged()) throw new NativeEntryChangedError('原生后台在保存基线期间发生变化');
    const candidate: PluginInstallation = { ...target, entryId: entry.id, owners: [nativeOwner(entry.id), ...target.owners], native: structuredClone(original.native) };
    return this.switchOwned(dataRoot, saved, original, candidate, this.nativeHooks(hooks), signal);
  }
  private async adoptManaged(dataRoot: string, saved: Replacements, record: PluginInstallation, hooks: PluginReloadHooks, signal: AbortSignal) {
    const prior = saved.plugins.find(row => row.packageName === record.packageName && row.managed);
    if (!prior) return undefined;
    this.assertNotQuarantined(record);
    if (saved.plugins.some(row => row !== prior && row.packageName === record.packageName)
      || (saved.installations ?? []).some(row => row.packageName !== record.packageName && row.capabilities.some(name => record.capabilities.includes(name)))
      || record.capabilities.some(name => !prior.capabilities.includes(name) && hooks.has(name)))
      throw new Error('后台包或能力与已有安装记录冲突');
    if (prior.capabilities.some(name => !record.capabilities.includes(name)))
      throw new Error('共享 provider 更新不能移除已安装的后台能力');
    const priorManifest = JSON.parse(await readFile(resolve(prior.directory, 'package.json'), 'utf8'));
    const incoming = await bindDesktopExtensionPeers(record.directory, resolve(import.meta.dirname, '../package.json'));
    const incomingVersion = record.provider?.version ?? incoming.version;
    const incomingDataVersion = record.provider?.dataVersion ?? incoming.dataVersion;
    if (valid(priorManifest.version) && lt(incomingVersion, priorManifest.version))
      throw new Error('provider 不能隐式降级，请使用明确的回退操作');
    if ((priorManifest.worka?.dataVersion ?? 1) !== incomingDataVersion)
      throw new Error('后台数据版本变化，需要显式迁移');
    await hooks.validateInstallation?.(record);
    const available = new Map<string, Entry>([
      ...[...this.loader().entries()].map(entry => [entry.id, entry] as const),
      ...[...this.isolatedSyntheticEntries.entries()],
    ]);
    const entries = prior.entries.map(row => available.get(row.id)).filter((entry): entry is Entry => !!entry);
    this.assertIsolated(entries);
    signal.throwIfAborted();
    const retiring = [...new Set([...prior.capabilities, ...record.capabilities])];
    const finishReload = hooks.beginReload?.(retiring);
    try {
      await hooks.retire(prior.capabilities);
      await this.unload(entries);
      for (const entry of entries) { entry.parent.remove(entry.options.id); this.managed.delete(entry.id); }
      try {
        signal.throwIfAborted();
        const mounted = await this.createOwned(record, hooks);
        this.verify([mounted], record.capabilities, hooks);
        signal.throwIfAborted();
        saved.plugins = saved.plugins.filter(row => row !== prior);
        (saved.installations ??= []).push(record);
        await this.write(dataRoot, saved);
        return record;
      } catch (cause) {
        try { await this.removeOwned(record, hooks); } catch {}
        for (const row of prior.entries) {
          if (this.isolatedRunner) {
            const config = hooks.configuration?.(prior.packageName);
            const handle = await this.isolatedRunner.mount({
              id: row.id, packageName: prior.packageName, directory: prior.directory,
              filename: row.current, capabilities: prior.capabilities, config,
            });
            this.makeIsolatedEntry(handle, prior.capabilities, config);
            this.managed.add(row.id);
          } else {
            await this.loader().root.create({ id: row.id, name: row.current } as Parameters<Loader['create']>[0]);
            const restoredEntry = this.loader().resolve(row.id);
            this.managed.add(restoredEntry.id);
            await restoredEntry.fiber?.await();
          }
        }
        throw cause;
      }
    } finally { finishReload?.(); }
  }
  private nativeHooks(hooks: PluginReloadHooks): PluginReloadHooks {
    return { ...hooks, validateInstallation: async record => {
      const receipt = await bindDesktopExtensionPeers(record.directory, resolve(import.meta.dirname, '../package.json'));
      if (receipt.packageName !== record.packageName || receipt.entry !== record.entry || receipt.integrity !== record.integrity
        || JSON.stringify([...receipt.capabilities].sort()) !== JSON.stringify([...record.capabilities].sort()))
        throw new Error('原生后台安装记录与固定制品不一致');
      await hooks.validateInstallation?.(record);
    } };
  }
  private async assertNativeTarget(current: PluginInstallation, candidate: PluginInstallation) {
    const before = await bindDesktopExtensionPeers(current.directory, resolve(import.meta.dirname, '../package.json'));
    const after = await bindDesktopExtensionPeers(candidate.directory, resolve(import.meta.dirname, '../package.json'));
    if (lt(after.version, before.version)) throw new Error('原生后台不能通过导入隐式降级');
    if ((before.dataVersion ?? 1) !== (after.dataVersion ?? 1)) throw new Error('原生后台数据版本变化，需要显式迁移');
  }
  private async removeOwned(record: PluginInstallation, hooks: PluginReloadHooks, previous?: PluginInstallation, expected?: Entry) {
    let entry: Entry | undefined;
    try { entry = this.ownedEntry(record); }
    catch (error) { if (!record.native || !previous) throw error; entry = this.ownedEntry(previous); }
    if (!entry) return;
    if (record.native && expected && entry !== expected) throw new NativeEntryChangedError('原生后台入口在切换期间被替换');
    const fiber = entry.fiber;
    const failures: unknown[] = [];
    const retiring = record.native ? record.capabilities.filter(name => this.ownsRegistration(fiber, hooks.owner?.(name))) : record.capabilities;
    const isolatedHandle = !record.native ? this.isolatedHandles.get(record.entryId) : undefined;
    if (isolatedHandle) {
      this.isolatedHandles.delete(record.entryId);
      this.isolatedSyntheticEntries.delete(record.entryId);
      this.managed.delete(record.entryId);
      try { await isolatedHandle.close(); } catch (error) { failures.push(error); }
      try { await hooks.retire(retiring); } catch (error) { failures.push(error); }
    } else {
      try { await hooks.retire(retiring); } catch (error) { failures.push(error); }
      try {
        if (record.native) {
          if (this.ownedEntry(record) !== entry || entry.fiber !== fiber) throw new NativeEntryChangedError('原生后台在排空期间发生变化');
          await this.unload([entry]);
        }
        else {
          // remove() is synchronous. Keep the original fiber until its native disposal settles.
          entry.parent.tree.remove(entry.options.id);
          while (fiber?.inertia) await fiber.inertia;
          this.managed.delete(record.entryId);
        }
      } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      this.quarantined.set(record.packageName, record.capabilities);
      throw new AggregateError(failures, '桌面后台资源未能完整关闭，已禁止重叠安装');
    }
  }
  private generation(record: PluginInstallation): ProviderGeneration {
    if (!record.provider) throw new Error('后台没有 provider 安装信息');
    const { directory, entry, capabilities, integrity } = record;
    const { version, source, dataVersion } = record.provider;
    return { directory, entry, capabilities: [...capabilities], integrity, version, ...(source ? { source } : {}), dataVersion };
  }
  private withGeneration(record: PluginInstallation, generation: ProviderGeneration): PluginInstallation {
    const { version, source, dataVersion, ...files } = generation;
    return { ...structuredClone(record), ...files, provider: { version, ...(source ? { source } : {}), dataVersion, claims: structuredClone(record.provider!.claims) } };
  }
  private addClaim(record: PluginInstallation, claim: ProviderClaim) {
    const claims = record.provider!.claims, existing = claims.find(row => row.ownerId === claim.ownerId && row.activation === claim.activation);
    if (existing && existing.range !== claim.range) throw new Error('同一次便笺激活不能改写 provider 版本要求');
    if (!existing) claims.push({ ...claim });
    if (!record.owners.includes(claim.ownerId)) record.owners.push(claim.ownerId);
  }
  private assertProviderTarget(current: PluginInstallation, target: ProviderGeneration, claims = current.provider?.claims ?? []) {
    if (!current.provider || current.provider.dataVersion !== target.dataVersion) throw new Error('provider 数据版本变化，需要显式迁移，不能自动切换');
    const pinned = current.owners.filter(owner => !current.provider!.claims.some(claim => claim.ownerId === owner));
    if (pinned.length && current.integrity !== target.integrity) throw new Error(`桌面固定后台制品仍被引用，不能替换：${pinned.join('、')}`);
    const conflicts = claims.filter(claim => !satisfies(target.version, claim.range));
    if (conflicts.length) throw new Error(`provider ${target.version} 不满足已有便笺版本要求：${conflicts.map(claim => `${claim.ownerId} ${claim.range}`).join('、')}`);
    if (current.capabilities.some(name => !target.capabilities.includes(name))) throw new Error('共享 provider 更新不能移除已安装的后台能力');
  }
  private async createOwned(record: PluginInstallation, hooks: PluginReloadHooks, from = record, expected?: Entry) {
    if (record.native) {
      let entry: Entry | undefined;
      try { entry = this.ownedEntry(from); }
      catch (error) { if (from === record) throw error; entry = this.ownedEntry(record); }
      if (!entry) throw new Error(`原生后台配置入口已移除：${record.packageName}`);
      if (expected && entry !== expected) throw new NativeEntryChangedError('原生后台入口在切换期间被替换');
      await this.mountNative(entry, resolve(record.directory, record.entry));
      return entry;
    }
    if (this.isolatedRunner) {
      const filename = resolve(record.directory, record.entry);
      const config = hooks.configuration?.(record.packageName);
      const handle = await this.isolatedRunner.mount({
        id: record.entryId,
        packageName: record.packageName,
        directory: record.directory,
        filename,
        capabilities: record.capabilities,
        config,
      });
      this.managed.add(record.entryId);
      return this.makeIsolatedEntry(handle, record.capabilities, config);
    }
    // The durable receipt owns restoration. Never add a second installation to the native profile.
    await this.loader().root.create({ id: record.entryId, name: resolve(record.directory, record.entry), inject: ['worka'],
      config: hooks.configuration?.(record.packageName) } as Parameters<Loader['create']>[0]);
    const entry = this.ownedEntry(record);
    if (!entry?.fiber) throw new Error('桌面后台入口未加载');
    this.managed.add(record.entryId);
    await entry.fiber.await();
    return entry;
  }
  private async switchOwned(dataRoot: string, saved: Replacements, current: PluginInstallation, candidate: PluginInstallation,
    hooks: PluginReloadHooks, signal?: AbortSignal, rollback = false) {
    if (current.provider || candidate.provider) throw new Error('provider 必须通过版本依赖管理更新');
    if (JSON.stringify([...current.capabilities].sort()) !== JSON.stringify([...candidate.capabilities].sort()))
      throw new Error('桌面后台更新必须保留已有能力声明');
    if (!hooks.validateInstallation) throw new Error('桌面后台更新需要完整性校验');
    const existing = this.ownedEntry(current);
    if (!existing || existing.fiber?.state !== FiberState.ACTIVE) throw new Error('已有桌面后台尚未恢复，不能切换版本');
    this.assertIsolated([existing]);
    const existingFiber = existing.fiber, existingOptions = existing.options;
    const previous = structuredClone(current);
    await hooks.validateInstallation(previous);
    await hooks.validateInstallation(candidate);
    signal?.throwIfAborted();
    if (current.native && (this.ownedEntry(current) !== existing || existing.fiber !== existingFiber || existing.options !== existingOptions))
      throw new NativeEntryChangedError('原生后台在校验期间发生变化');
    if (current.native) this.assertNativeOwnership(existing, current.capabilities, hooks);
    // Until the final atomic receipt write, a restart always restores the committed old generation.
    // Failed teardown must never be followed by another instance in this process.
    const finishReload = hooks.beginReload?.([...new Set([...current.capabilities, ...candidate.capabilities])]);
    try {
      await this.removeOwned(current, hooks, undefined, existing);
      try {
        signal?.throwIfAborted();
        const entry = await this.createOwned(candidate, hooks, current, existing);
        this.verify([entry], candidate.capabilities, hooks);
        signal?.throwIfAborted();
        if (!rollback) {
          const { directory, entry, capabilities, integrity } = previous;
          candidate.previous = { directory, entry, capabilities, integrity };
        } else delete candidate.previous;
        saved.installations = saved.installations!.map(row => row === current ? candidate : row);
        await this.write(dataRoot, saved);
        return candidate;
      } catch (cause) {
        if (cause instanceof NativeEntryChangedError) throw cause;
        try { await this.removeOwned(candidate, hooks, current, existing); }
        catch (cleanup) { throw new AggregateError([cause, cleanup], '桌面后台更新失败且新版资源未关闭，已停止恢复'); }
        let previousReady = false;
        try {
          await hooks.validateInstallation(previous);
          const entry = await this.createOwned(previous, hooks, candidate, existing);
          this.verify([entry], previous.capabilities, hooks);
          previousReady = true;
          // The old receipt was never changed if persistence failed; no recovery write is necessary.
        } catch (recovery) {
          if (!previousReady) {
            try { await this.removeOwned(previous, hooks); }
            catch (cleanup) { throw new AggregateError([cause, recovery, cleanup], '桌面后台更新失败，旧版恢复和资源释放也未完成'); }
          }
          throw new AggregateError([cause, recovery], '桌面后台更新失败，旧版恢复也未完成');
        }
        throw new Error(`桌面后台更新失败，已恢复旧版：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
    } finally { finishReload?.(); }
  }
  private async reloadOwned(input: PluginReloadInput, saved: Replacements, current: PluginInstallation, hooks: PluginReloadHooks, signal: AbortSignal) {
    if (current.provider) throw new Error('provider 必须通过版本依赖管理更新');
    const target = input.ownedInstallation;
    if (!target) throw new Error('桌面共享后台绑定固定制品，不能通过本地重载隐式替换');
    if (input.entryIds.length !== 1 || input.entryIds[0] !== current.entryId
      || await realpath(input.previousDirectory) !== current.directory
      || JSON.stringify([...input.previousCapabilities].sort()) !== JSON.stringify([...current.capabilities].sort()))
      throw new Error('桌面后台运行代际已变化，请重新读取后更新');
    const path = await this.ownedPath(input.directory, target.entry);
    if (path.directory !== await realpath(resolve(input.dataRoot, 'desktop-extensions', target.integrity)))
      throw new Error('新版桌面后台必须使用已暂存的固定制品目录');
    const candidate: PluginInstallation = { ...structuredClone(current), directory: path.directory, entry: path.entry,
      integrity: target.integrity, capabilities: [...input.capabilities] };
    const validateInstallation = async (record: PluginInstallation) => {
      const receipt = await bindDesktopExtensionPeers(record.directory, target.hostAnchor);
      if (receipt.packageName !== record.packageName || receipt.entry !== record.entry || receipt.integrity !== record.integrity
        || JSON.stringify([...receipt.capabilities].sort()) !== JSON.stringify([...record.capabilities].sort()))
        throw new Error('桌面后台安装记录与固定制品不一致');
      return receipt;
    };
    const before = await validateInstallation(current), after = await validateInstallation(candidate);
    if ((before.dataVersion ?? 1) !== (after.dataVersion ?? 1)) throw new Error('后台数据版本变化，需要显式迁移，不能直接重载');
    if (path.directory === current.directory) {
      const entry = this.ownedEntry(current);
      if (!entry) throw new Error('已有桌面后台尚未恢复，不能重复重载');
      this.verify([entry], current.capabilities, hooks);
      signal.throwIfAborted();
      return { directory: current.directory, entryIds: [current.entryId] };
    }
    const installed = await this.switchOwned(input.dataRoot, saved, current, candidate,
      { ...hooks, validateInstallation: async record => { await validateInstallation(record); } }, signal);
    return { directory: installed.directory, entryIds: [installed.entryId] };
  }
  /** Shared providers switch only after every current consumer and the proposed claim agree. */
  private async switchProvider(dataRoot: string, saved: Replacements, current: PluginInstallation, candidate: PluginInstallation,
    hooks: PluginReloadHooks, signal?: AbortSignal, rollback = false) {
    const target = this.generation(candidate);
    this.assertProviderTarget(current, target, candidate.provider!.claims);
    const existing = this.ownedEntry(current);
    if (existing) this.assertIsolated([existing]);
    else if (!hooks.validateInstallation) throw new Error('provider 恢复更新需要完整性校验');
    for (const name of candidate.capabilities) if (!current.capabilities.includes(name) && hooks.has(name)) throw new Error('provider 能力名称与已运行插件冲突');
    await hooks.validateInstallation?.(candidate);
    // A peer-incompatible committed provider can have no native entry. Apply
    // first-install ownership and quarantine checks before recovering it.
    if (!existing) await this.assertNewInstallation(candidate, saved, hooks);
    signal?.throwIfAborted();
    const previous = structuredClone(current);
    current.provider!.pending = { kind: 'upgrade', target };
    await this.write(dataRoot, saved);
    // A failed close can leave external resources alive. Do not mount either generation again in this process.
    const finishReload = hooks.beginReload?.([...new Set([...current.capabilities, ...candidate.capabilities])]);
    try {
      await this.removeOwned(current, hooks);
      try {
        signal?.throwIfAborted();
        const entry = await this.createOwned(candidate, hooks, current);
        this.verify([entry], candidate.capabilities, hooks);
        signal?.throwIfAborted();
        if (!rollback) candidate.provider!.previous = this.generation(previous);
        saved.installations = saved.installations!.map(row => row === current ? candidate : row);
        await this.write(dataRoot, saved);
        return candidate;
      } catch (cause) {
        // Candidate teardown must finish before the previous code can own these resources again.
        try { await this.removeOwned(candidate, hooks); }
        catch (cleanup) { throw new AggregateError([cause, cleanup], 'provider 更新失败且新版资源未关闭，已停止恢复'); }
        if (!existing) {
          // The old generation was already unavailable; restore its receipt,
          // without importing incompatible code or retaining a failed intent.
          saved.installations = saved.installations!.map(row => row === current ? previous : row);
          await this.write(dataRoot, saved);
          throw new Error('provider 恢复更新失败，原安装记录已保留', { cause });
        }
        let previousReady = false;
        try {
          await hooks.validateInstallation?.(previous);
          const entry = await this.createOwned(previous, hooks);
          this.verify([entry], previous.capabilities, hooks);
          previousReady = true;
          saved.installations = saved.installations!.map(row => row.packageName === current.packageName ? previous : row);
          await this.write(dataRoot, saved);
        } catch (recovery) {
          if (!previousReady) {
            try { await this.removeOwned(previous, hooks); }
            catch (cleanup) { throw new AggregateError([cause, recovery, cleanup], 'provider 更新失败，旧版恢复和资源释放也未完成'); }
          }
          throw new AggregateError([cause, recovery], 'provider 更新失败，旧版恢复也未完成');
        }
        throw new Error(`provider 更新失败，已恢复旧版：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
    } finally { finishReload?.(); }
  }
  /** Install already-validated package bytes through the existing DSH loader. */
  install(input: PluginInstallInput, hooks: PluginReloadHooks, signal?: AbortSignal): Promise<PluginInstallation> {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.lanes.run('reload', async () => {
      if (this.closed) throw new Error('插件更新器正在关闭');
      const combined = signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal;
      combined.throwIfAborted();
      if (!input.packageName || !input.integrity || !input.ownerId || input.capabilities.some(name => !/^[a-z][a-z0-9-]*$/.test(name)))
        throw new Error('无效的桌面后台安装信息');
      if (input.provider && (!providerVersion(input.provider) || !providerClaim(input.provider.claim)
        || input.provider.claim.ownerId !== input.ownerId || !satisfies(input.provider.version, input.provider.claim.range)))
        throw new Error('无效或不兼容的 provider 安装要求');
      const path = await this.ownedPath(input.directory, input.entry);
      const saved = await this.read(input.dataRoot), installations = saved.installations ??= [];
      const record: PluginInstallation = { packageName: input.packageName, directory: path.directory, entry: path.entry,
        capabilities: [...new Set(input.capabilities)].sort(), integrity: input.integrity,
        entryId: `worka-owned-${createHash('sha256').update(input.packageName).digest('hex').slice(0, 24)}`, owners: [input.ownerId],
        ...(input.provider ? { provider: { version: input.provider.version, ...(input.provider.source ? { source: input.provider.source } : {}),
          dataVersion: input.provider.dataVersion, claims: [{ ...input.provider.claim }] } } : {}) };
      const previous = installations.find(row => row.packageName === input.packageName);
      if (previous) {
        if (previous.native && input.provider) throw new Error('原生后台绑定不能隐式改为便笺 Provider 安装');
        if (previous.provider?.pending) throw new Error('provider 上次安装或更新尚未恢复，请先重启宿主');
        if (previous.integrity !== record.integrity || previous.entry !== record.entry
          || JSON.stringify([...previous.capabilities].sort()) !== JSON.stringify(record.capabilities)) {
          if (previous.native && previous.owners.every(id => id === nativeOwner(previous.entryId))) {
            const candidate = { ...record, entryId: previous.entryId, owners: [...previous.owners, input.ownerId], native: structuredClone(previous.native) };
            await this.assertNativeTarget(previous, candidate);
            return this.switchOwned(input.dataRoot, saved, previous, candidate, this.nativeHooks(hooks), combined);
          }
          if (!input.provider || !previous.provider) throw new Error('桌面后台已安装另一版本或能力声明，不能隐式替换');
          if (lt(input.provider.version, previous.provider.version)) throw new Error('provider 不能隐式降级，请使用明确的回退操作');
          const candidate = this.withGeneration(previous, this.generation(record));
          this.addClaim(candidate, input.provider.claim);
          return this.switchProvider(input.dataRoot, saved, previous, candidate, hooks, combined);
        }
        const entry = this.ownedEntry(previous);
        if (!entry) throw new Error('已有桌面后台尚未恢复，不能重复安装');
        await hooks.validateInstallation?.(previous);
        this.verify([entry], previous.capabilities, hooks);
        combined.throwIfAborted();
        const before = JSON.stringify(previous);
        if (input.provider) {
          if (previous.provider && (previous.provider.version !== input.provider.version || previous.provider.dataVersion !== input.provider.dataVersion))
            throw new Error('同一 provider 制品的版本或数据声明不一致');
          // A real bundled seed has no invented source. Only a verified identical publication may bind it later.
          await hooks.validateInstallation?.(record);
          previous.provider ??= { version: input.provider.version, dataVersion: input.provider.dataVersion, claims: [] };
          delete previous.previous;
          previous.provider.source ??= input.provider.source;
          this.addClaim(previous, input.provider.claim);
        } else if (!previous.owners.includes(input.ownerId)) {
          previous.owners.push(input.ownerId);
        }
        if (JSON.stringify(previous) !== before) await this.write(input.dataRoot, saved);
        return previous;
      }
      const native = await this.adoptNative(input.dataRoot, saved, record, hooks, combined);
      if (native) return native;
      const managedAdopted = await this.adoptManaged(input.dataRoot, saved, record, hooks, combined);
      if (managedAdopted) return managedAdopted;
      await this.assertNewInstallation(record, saved, hooks);
      await hooks.validateInstallation?.(record);
      combined.throwIfAborted();
      if (record.provider) {
        record.provider.pending = { kind: 'install', target: this.generation(record) };
        installations.push(record);
        await this.write(input.dataRoot, saved);
      }
      try {
        const entry = await this.createOwned(record, hooks);
        this.verify([entry], record.capabilities, hooks);
        combined.throwIfAborted();
        if (record.provider) delete record.provider.pending;
        else installations.push(record);
        await this.write(input.dataRoot, saved);
        return record;
      } catch (cause) {
        const failures: unknown[] = [cause];
        if (record.provider) {
          saved.installations = installations.filter(row => row !== record);
          try { await this.write(input.dataRoot, saved); } catch (cleanup) { failures.push(cleanup); }
        }
        try { await this.removeOwned(record, hooks); } catch (cleanup) { failures.push(cleanup); }
        if (failures.length > 1) throw new AggregateError(failures, '桌面后台安装失败且清理未完成');
        throw cause;
      }
    });
  }
  /** Release only this desktop's claims; the last claim is removed durably before native cleanup. */
  release(dataRoot: string, ownerId: string, hooks: PluginReloadHooks): Promise<void> {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.lanes.run('reload', () => this.releaseClaims(dataRoot, ownerId, hooks));
  }
  /** Commit a note activation, or discard its candidate claims after a failed activation. */
  retainProviderClaims(dataRoot: string, ownerId: string, activation: string | undefined, hooks: PluginReloadHooks): Promise<void> {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.lanes.run('reload', () => this.releaseClaims(dataRoot, ownerId, hooks, { activation }));
  }
  private async releaseClaims(dataRoot: string, ownerId: string, hooks: PluginReloadHooks, retain?: { activation: string | undefined }) {
      if (this.closed) throw new Error('插件更新器正在关闭');
      const saved = await this.read(dataRoot), removed: PluginInstallation[] = [];
      let dirty = false;
      // Native cutovers commit their receipts themselves. Finish those before
      // ordinary removals, whose empty owner rows cannot be persisted midway.
      for (const record of saved.installations ?? []) if (record.native && record.owners.includes(ownerId)) {
        if (ownerId === nativeOwner(record.entryId) || retain) continue;
        const owners = record.owners.filter(owner => owner !== ownerId);
        if (owners.every(owner => owner === nativeOwner(record.entryId)) && record.integrity !== record.native.baseline.integrity) {
          const candidate = { ...structuredClone(record), ...record.native.baseline, owners };
          delete candidate.previous;
          await this.switchOwned(dataRoot, saved, record, candidate, this.nativeHooks(hooks), undefined, true);
          dirty = false;
        } else { record.owners = owners; dirty = true; }
      }
      for (const record of saved.installations ?? []) if (!record.native && record.owners.includes(ownerId)) {
        if (retain && !record.provider?.claims.some(claim => claim.ownerId === ownerId)) continue;
        dirty = true;
        if (record.provider) {
          record.provider.claims = record.provider.claims.filter(claim => claim.ownerId !== ownerId
            || retain?.activation !== undefined && claim.activation === retain.activation);
          if (record.provider.claims.some(claim => claim.ownerId === ownerId)) continue;
        }
        const entry = this.ownedEntry(record);
        if (record.owners.length === 1 && entry) this.assertIsolated([entry]);
        record.owners = record.owners.filter(owner => owner !== ownerId);
        if (!record.owners.length) removed.push(record);
      }
      saved.installations = (saved.installations ?? []).filter(record => record.owners.length);
      if (dirty) await this.write(dataRoot, saved);
      const failures: unknown[] = [];
      for (const record of removed) {
        try { await this.removeOwned(record, hooks); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, '桌面后台释放未完成；已撤销后续启动恢复');
  }
  private entries(ids: readonly string[]): Entry[] {
    const available = new Map<string, Entry>([
      ...[...this.loader().entries()].map(entry => [entry.id, entry] as const),
      ...this.isolatedSyntheticEntries.entries(),
    ]);
    return ids.map(id => {
      const entry = available.get(id);
      if (!entry || entry.options.group || entry.disabled) throw new Error(`插件入口不可单独更新：${id}`);
      return entry;
    });
  }
  private assertIsolated(entries: readonly Entry[]) {
    const fibers = new Set(entries.map(entry => entry.fiber).filter((fiber): fiber is Fiber => !!fiber?.runtime));
    if (!fibers.size) return;
    const owned = (fiber: Fiber) => {
      for (let current = fiber; current.uid; current = current.parent.fiber) {
        if (fibers.has(current)) return true;
        if (current === current.parent.fiber) break;
      }
      return false;
    };
    // Removing a native service may cascade into unrelated plugins and agents.
    for (const key of Reflect.ownKeys(this.ctx.reflect.store)) {
      const impl = this.ctx.reflect.store[key as keyof typeof this.ctx.reflect.store];
      if (impl && owned(impl.fiber)) throw new Error(`插件提供宿主服务 ${impl.name}，不能在任务运行中替换`);
    }
    for (const fiber of fibers) for (const sibling of fiber.runtime?.fibers ?? []) {
      if (!fibers.has(sibling)) throw new Error('同一插件模块还有未包含的运行入口，不能局部卸载');
    }
  }
  private async unload(entries: readonly Entry[]) {
    const isolated = entries.filter(entry => this.isolatedSyntheticEntries.has(entry.id));
    for (const entry of isolated) {
      const handle = this.isolatedHandles.get(entry.id);
      this.isolatedHandles.delete(entry.id);
      await handle?.close();
    }
    const fibers = entries.map(entry => entry.fiber).filter((fiber): fiber is Fiber => !!fiber?.runtime);
    // This is DSH's HMR path. Disposing a fiber directly would mark its loader entry disabled.
    for (const callback of new Set(fibers.map(fiber => fiber.runtime!.callback))) this.ctx.registry.delete(callback);
    for (const fiber of fibers) while (fiber.inertia) await fiber.inertia;
    for (const entry of entries) entry.fiber = undefined;
  }
  private async mount(entries: readonly Entry[], names: readonly string[], pending = false) {
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      entry.options.name = names[index]!;
      await entry.init();
      if (!entry.fiber) throw new Error(`插件入口未加载：${entry.id}`);
      await entry.fiber.await();
      if (entry.fiber.state !== FiberState.ACTIVE && !(pending && entry.fiber.state === FiberState.PENDING))
        throw new Error(`插件入口未就绪：${entry.id}`);
    }
  }
  private async mountNative(entry: Entry, filename: string) {
    if (entry._initTask) throw new Error('原生后台正在初始化，不能同时切换版本');
    const options = entry.options;
    let initialized: Promise<void>;
    // Entry.init captures its module name before the first await. Keep the
    // profile's options object untouched, including during unrelated writes.
    entry.options = { ...options, name: pathToFileURL(filename).href };
    try { initialized = entry.init(); }
    finally { entry.options = options; }
    await initialized;
    if (![...this.loader().entries()].includes(entry) || entry.options !== options)
      throw new NativeEntryChangedError('原生后台入口在加载期间发生变化');
    if (!entry.fiber) throw new Error(`插件入口未加载：${entry.id}`);
    const fiber = entry.fiber;
    this.nativeGenerations.set(entry, { filename, originalName: options.name, fiber });
    await fiber.await();
    if (![...this.loader().entries()].includes(entry) || entry.options !== options || entry.fiber !== fiber)
      throw new NativeEntryChangedError('原生后台入口在启动期间发生变化');
    if (entry.fiber.state !== FiberState.ACTIVE && entry.fiber.state !== FiberState.PENDING)
      throw new Error(`插件入口未就绪：${entry.id}`);
  }
  private verify(entries: readonly Entry[], names: readonly string[], hooks: PluginReloadHooks) {
    if (entries.some(entry => entry.fiber?.state !== FiberState.ACTIVE)) throw new Error('新版插件尚未实际运行');
    const missing = names.filter(name => !hooks.has(name));
    if (missing.length) throw new Error(`新版插件缺少后台能力：${missing.join('、')}`);
    for (const entry of entries) if (this.nativeGenerations.has(entry)) this.assertNativeOwnership(entry, names, hooks);
    this.assertIsolated(entries);
  }
  /** Initial backends use the same native entries and durable generations as updates. */
  async installBuilt(input: PluginBuiltInstallInput, hooks: PluginReloadHooks, signal?: AbortSignal) {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.lanes.run('reload', async () => {
      if (this.closed) throw new Error('插件更新器正在关闭');
      signal?.throwIfAborted();
      const directory = await realpath(input.directory);
      const id = `worka-backend-${createHash('sha256').update(input.packageName).digest('hex').slice(0, 24)}`;
      const existing = [...this.loader().entries()].find(entry => entry.id === id) ?? this.isolatedSyntheticEntries.get(id);
      if (existing) {
        this.verify([existing], input.capabilities, hooks);
        return { directory: (await this.read(input.dataRoot)).plugins.find(row => row.packageName === input.packageName)?.directory ?? directory, entryIds: [id] };
      }
      if (input.capabilities.some(name => hooks.has(name))) throw new Error('插件能力已由其他后台提供');
      const require = createRequire(resolve(directory, 'package.json'));
      let filename: string;
      try { filename = require.resolve(input.packageName); } catch { filename = require.resolve(directory); }
      filename = await realpath(filename);
      const suffix = relative(directory, filename);
      if (suffix.startsWith('..') || isAbsolute(suffix)) throw new Error('插件入口不在固定制品目录中');
      if (this.isolatedRunner) {
        let entry: Entry | undefined;
        try {
          const config = hooks.configuration?.(input.packageName);
          const handle = await this.isolatedRunner.mount({
            id,
            packageName: input.packageName,
            directory,
            filename,
            capabilities: input.capabilities,
            config,
          });
          entry = this.makeIsolatedEntry(handle, input.capabilities, config);
          this.verify([entry], input.capabilities, hooks);
          signal?.throwIfAborted();
          await this.save(input.dataRoot, { packageName: input.packageName, capabilities: [...input.capabilities], previousCapabilities: [],
            managed: true, directory, entries: [{ id, baseUrl: entry.ctx.baseUrl!, original: filename, current: filename, previous: filename }] });
          this.managed.add(id);
          return { directory, entryIds: [id] };
        } catch (cause) {
          try { await hooks.retire(input.capabilities); }
          finally { if (entry) { await this.unload([entry]); entry.parent.remove(entry.options.id); } }
          throw new Error(`后台安装未完成，已撤销本次加载：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
        }
      }
      await this.loader().import(filename);
      let entry: Entry | undefined;
      try {
        // root.create is the native in-memory entry API; unlike loader.create it never writes the running profile.
        await this.loader().root.create({ id, name: filename } as Parameters<Loader['create']>[0]);
        entry = this.loader().resolve(id);
        await entry.fiber?.await();
        this.verify([entry], input.capabilities, hooks);
        signal?.throwIfAborted();
        await this.save(input.dataRoot, { packageName: input.packageName, capabilities: [...input.capabilities], previousCapabilities: [],
          managed: true, directory, entries: [{ id, baseUrl: entry.ctx.baseUrl!, original: filename, current: filename, previous: filename }] });
        this.managed.add(id);
        return { directory, entryIds: [id] };
      } catch (cause) {
        entry ??= [...this.loader().entries()].find(row => row.id === id);
        try { await hooks.retire(input.capabilities); }
        finally { if (entry) { await this.unload([entry]); entry.parent.remove(entry.options.id); } }
        throw new Error(`后台安装未完成，已撤销本次加载：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
    });
  }
  async reload(input: PluginReloadInput, hooks: PluginReloadHooks, signal?: AbortSignal) {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.lanes.run('reload', async () => {
      if (this.closed) throw new Error('插件更新器正在关闭');
      const combined = signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal;
      combined.throwIfAborted();
      const saved = await this.read(input.dataRoot);
      const installed = saved.installations?.find(record => record.packageName === input.packageName);
      if (installed) return this.reloadOwned(input, saved, installed, hooks, combined);
      if (input.ownedInstallation) throw new Error('桌面后台安装记录已变化，请重新读取后更新');
      const entries = this.entries(input.entryIds);
      if (!entries.length || entries.some(entry => entry.fiber?.state !== FiberState.ACTIVE)) throw new Error('只支持更新正在运行的后台插件');
      this.assertIsolated(entries);
      const before = await realpath(input.previousDirectory), after = await realpath(input.directory);
      if (before === after) throw new Error('新版插件必须使用独立的固定目录');
      const prior = saved.plugins.find(plugin => plugin.packageName === input.packageName);
      const replacements: SavedEntry[] = [];
      for (const entry of entries) {
        const baseUrl = entry.ctx.baseUrl!;
        const filename = entry.options.name.startsWith('file:') ? fileURLToPath(entry.options.name)
          : createRequire(baseUrl).resolve(entry.options.name);
        const suffix = relative(before, await realpath(filename));
        if (suffix.startsWith('..') || isAbsolute(suffix)) throw new Error('运行入口与目标插件目录不匹配');
        // A new release may move its package entry (e.g. dist/index.js -> dist/main.js).
        const require = createRequire(resolve(before, 'package.json'));
        let main: string | undefined;
        try { main = await realpath(require.resolve(input.packageName)); }
        catch { try { main = await realpath(require.resolve(before)); } catch {} }
        const nextRequire = createRequire(resolve(after, 'package.json'));
        let current = resolve(after, suffix);
        if (main === await realpath(filename)) {
          try { current = nextRequire.resolve(input.packageName); }
          catch { current = nextRequire.resolve(after); }
        }
        current = await realpath(current);
        const nextSuffix = relative(after, current);
        if (nextSuffix.startsWith('..') || isAbsolute(nextSuffix)) throw new Error('新版运行入口不在固定制品目录中');
        // Resolve and parse fresh code before revoking the old provider. No apply() runs here.
        await entry.parent.tree.import(current);
        const old = prior?.entries.find(row => row.id === entry.id && row.current === entry.options.name && row.baseUrl === baseUrl);
        replacements.push({ id: entry.id, baseUrl, original: old?.original ?? entry.options.name, previous: entry.options.name, current });
      }
      signal?.throwIfAborted();
      const retiring = [...new Set([...input.previousCapabilities, ...input.capabilities])];
      const finishReload = hooks.beginReload?.(retiring);
      try {
        // A failed resource close cannot safely be followed by a second instance.
        try { await hooks.retire(retiring); }
        catch (cause) {
          await this.unload(entries);
          throw new Error('旧版后台资源未能完整关闭，已停止本插件更新；其他插件继续运行', { cause });
        }
        try {
          // Extension cleanup errors must propagate; Cordis logs effect cleanup failures itself.
          await this.unload(entries);
          signal?.throwIfAborted();
          await this.mount(entries, replacements.map(row => row.current));
          this.verify(entries, input.capabilities, hooks);
          signal?.throwIfAborted();
          const record = { packageName: input.packageName, capabilities: [...input.capabilities], directory: after, previousDirectory: before, ...(prior?.managed ? {managed: true} : {}),
            previousCapabilities: [...input.previousCapabilities], entries: replacements };
          await this.save(input.dataRoot, record);
          return { directory: after, entryIds: entries.map(entry => entry.id) };
        } catch (cause) {
          try {
            await hooks.retire(retiring);
            await this.unload(entries);
            await this.mount(entries, replacements.map(row => row.previous));
            this.verify(entries, input.previousCapabilities, hooks);
          } catch (recovery) { throw new AggregateError([cause, recovery], '插件更新失败，旧版恢复也未完成；其他插件未重载'); }
          throw new Error(`插件更新失败，已恢复旧版：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
        }
      } finally { finishReload?.(); }
    });
  }
  /** Before Worka is provided, dependent plugin fibers are still PENDING. */
  async restore(dataRoot: string, hooks: PluginReloadHooks) {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.lanes.run('reload', async () => {
      await this.restoreEntries(dataRoot, hooks);
      await this.restoreInstalled(dataRoot, hooks);
    });
  }
  private async restoreInstallationPrevious(dataRoot: string, saved: Replacements, current: PluginInstallation, hooks: PluginReloadHooks) {
    let candidate: PluginInstallation;
    if (current.provider?.previous) {
      this.assertProviderTarget(current, current.provider.previous);
      candidate = this.withGeneration(current, current.provider.previous);
    } else {
      if (current.provider || !current.previous) throw new Error('该后台没有可恢复的上一代');
      candidate = { ...structuredClone(current), ...current.previous };
      delete candidate.previous;
    }
    await hooks.validateInstallation?.(candidate);
    // ownedEntry rejects a profile override. Never retire an entry belonging to someone else.
    if (this.ownedEntry(current)) await this.removeOwned(current, hooks);
    try {
      const entry = await this.createOwned(candidate, hooks, current);
      if (entry.fiber?.state !== FiberState.PENDING) this.verify([entry], candidate.capabilities, hooks);
      saved.installations = saved.installations!.map(row => row.packageName === current.packageName ? candidate : row);
      await this.write(dataRoot, saved);
      return { record: candidate, entry };
    } catch (cause) {
      try { await this.removeOwned(candidate, hooks); }
      catch (cleanup) { throw new AggregateError([cause, cleanup], 'provider 上一代恢复失败且资源未关闭'); }
      throw cause;
    }
  }
  private async restoreInstalled(dataRoot: string, hooks: PluginReloadHooks) {
    if (this.closed) throw new Error('插件更新器正在关闭');
    const saved = await this.read(dataRoot);
    const pending = new Set<{ record: PluginInstallation; entry: Entry }>();
    // A pending first install never committed. An interrupted upgrade restores its last committed bytes.
    const interrupted = (saved.installations ?? []).some(record => record.provider?.pending);
    if (interrupted) {
      saved.installations = (saved.installations ?? []).filter(record => record.provider?.pending?.kind !== 'install');
      for (const record of saved.installations) if (record.provider) delete record.provider.pending;
      await this.write(dataRoot, saved);
    }
    for (const record of saved.installations ?? []) {
      try {
        const path = await this.ownedPath(record.directory, record.entry);
        if (path.directory !== record.directory || path.entry !== record.entry) throw new Error('桌面后台安装路径已变化');
        let entry = this.ownedEntry(record);
        if (record.native) {
          if (!entry) throw new Error(`原生后台配置入口已移除：${record.packageName}`);
          await this.nativeHooks(hooks).validateInstallation!(record);
          const generation = this.nativeGenerations.get(entry);
          if (generation?.filename !== resolve(record.directory, record.entry) || generation.fiber !== entry.fiber) {
            this.assertIsolated([entry]);
            await this.removeOwned(record, hooks);
            entry = await this.createOwned(record, hooks);
          }
        } else if (!entry) {
          await this.assertNewInstallation(record, saved, hooks);
          await hooks.validateInstallation?.(record);
          if (this.closed) return;
          entry = await this.createOwned(record, hooks);
        }
        if (!entry?.fiber) throw new Error('保存的桌面后台入口未加载');
        pending.add({ record, entry });
      } catch (cause) {
        if (record.provider?.previous || record.previous) {
          try {
            pending.add(await this.restoreInstallationPrevious(dataRoot, saved, record, hooks));
            this.ctx.logger.error(new Error(`后台当前版本恢复失败，已选择上一代：${record.packageName}`, { cause }));
            continue;
          } catch (recovery) { cause = new AggregateError([cause, recovery], 'provider 恢复失败'); }
        }
        // A conflicting native entry belongs to someone else and must remain untouched.
        let owned: Entry | undefined;
        try { owned = this.ownedEntry(record); } catch {}
        const generation = owned && this.nativeGenerations.get(owned);
        if (owned && (!record.native || generation?.filename === resolve(record.directory, record.entry) && generation.fiber === owned.fiber)) {
          try { await this.removeOwned(record, hooks); }
          catch (cleanup) { this.ctx.logger.error(new AggregateError([cause, cleanup], '桌面后台恢复失败且清理未完成')); continue; }
        }
        this.ctx.logger.error(new Error(`桌面后台恢复失败，已保留安装记录：${record.packageName}`, { cause }));
      }
    }
    this.stopOwnedRestore?.();
    this.pendingOwnedRestoreCount = 0;
    if (!pending.size) return;
    this.pendingOwnedRestoreCount = pending.size;
    let stop = () => {};
    const check = () => {
      if (this.closed) return;
      for (const restored of pending) {
        if (restored.entry.fiber && unsettled.includes(restored.entry.fiber.state)) continue;
        pending.delete(restored);
        this.pendingOwnedRestoreCount = pending.size;
        void this.lanes.run('reload', async () => {
          if (this.closed) return;
          const { entry } = restored;
          // A last-owner release may have won the lane while activation settled.
          const live = await this.read(dataRoot);
          const record = live.installations?.find(row => row.entryId === restored.record.entryId && row.integrity === restored.record.integrity);
          if (!record) return;
          try {
            await entry.fiber?.await();
            if (this.ownedEntry(record) !== entry) throw new Error('桌面后台原生入口已变化');
            this.verify([entry], record.capabilities, hooks);
          } catch (cause) {
            if (record.provider?.previous || record.previous) {
              try {
                await this.restoreInstallationPrevious(dataRoot, live, record, hooks);
                this.ctx.logger.error(new Error(`后台新版启动失败，已恢复上一代：${record.packageName}`, { cause }));
                return;
              } catch (recovery) { cause = new AggregateError([cause, recovery], 'provider 启动恢复失败'); }
            }
            try { await this.removeOwned(record, hooks); }
            catch (cleanup) { throw new AggregateError([cause, cleanup], '桌面后台启动失败且清理未完成'); }
            throw new Error(`桌面后台启动失败，已保留安装记录：${record.packageName}`, { cause });
          }
        }).catch(error => this.ctx.logger.error(error));
      }
      if (!pending.size) stop();
    };
    stop = this.ctx.on('internal/status', check, { global: true });
    this.stopOwnedRestore = stop;
    check();
  }
  /** Switch an independently updated backend back to its previous generation. */
  rollback(dataRoot: string, packageName: string, hooks: PluginReloadHooks): Promise<{ directory?: string; capabilities: string[] }> {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.lanes.run('reload', async () => {
      if (this.closed) throw new Error('插件更新器正在关闭');
      const saved = await this.read(dataRoot);
      const installed = saved.installations?.find(row => row.packageName === packageName);
      if (installed?.provider) {
        if (installed.provider.pending) throw new Error('provider 更新尚未恢复，请先重启宿主');
        if (!installed.provider.previous) throw new Error('该 provider 没有可回退的上一代');
        const candidate = this.withGeneration(installed, installed.provider.previous);
        const restored = await this.switchProvider(dataRoot, saved, installed, candidate, hooks, this.stopping.signal, true);
        return { directory: restored.directory, capabilities: restored.capabilities };
      }
      if (installed?.previous) {
        const candidate = { ...structuredClone(installed), ...installed.previous };
        delete candidate.previous;
        const restored = await this.switchOwned(dataRoot, saved, installed, candidate, hooks, this.stopping.signal, true);
        return { directory: restored.directory, capabilities: restored.capabilities };
      }
      const record = saved.plugins.find(row => row.packageName === packageName);
      if (!record || record.entries.every(row => row.previous === row.current)) throw new Error('该后台插件没有可回退的上一代');
      const entries = this.entries(record.entries.map(row => row.id));
      this.assertIsolated(entries);
      const current = structuredClone(record);
      try { await this.restorePrevious(dataRoot, record, entries, hooks); }
      catch (cause) {
        try {
          await hooks.retire([...new Set([...current.capabilities, ...current.previousCapabilities])]);
          await this.unload(entries);
          await this.mount(entries, current.entries.map(row => row.current));
          this.verify(entries, current.capabilities, hooks);
          await this.save(dataRoot, current);
        } catch (recovery) { throw new AggregateError([cause, recovery], '插件回退失败，当前版本恢复也未完成'); }
        throw new Error(`插件回退失败，已保留当前版本：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
      return { directory: record.directory, capabilities: record.capabilities };
    });
  }
  /** Remove a backend Worka installed (`managed`): the durable record goes first, so it is never restored again. */
  remove(dataRoot: string, packageName: string, hooks: PluginReloadHooks): Promise<void> {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    return this.lanes.run('reload', async () => {
      if (this.closed) throw new Error('插件更新器正在关闭');
      const saved = await this.read(dataRoot);
      const installed = saved.installations?.find(row => row.packageName === packageName);
      if (installed?.native) throw new Error('原生后台由宿主配置拥有，不能通过桌面插件卸载');
      if (installed?.provider) {
        const consumers = installed.owners.filter(owner => !owner.startsWith('manual:'));
        if (consumers.length) throw new Error(`provider 仍被便笺或桌面引用，不能卸载：${consumers.join('、')}`);
        const entry = this.ownedEntry(installed);
        if (entry) this.assertIsolated([entry]);
        saved.installations = saved.installations!.filter(row => row !== installed);
        await this.write(dataRoot, saved);
        await this.removeOwned(installed, hooks);
        return;
      }
      const record = saved.plugins.find(row => row.packageName === packageName);
      if (!record?.managed) throw new Error('只能卸载由 Worka 安装的后台插件');
      const available = new Map<string, Entry>([
        ...[...this.loader().entries()].map(entry => [entry.id, entry] as const),
        ...this.isolatedSyntheticEntries.entries(),
      ]);
      const entries = record.entries.map(row => available.get(row.id)).filter((entry): entry is Entry => !!entry);
      this.assertIsolated(entries);
      saved.plugins = saved.plugins.filter(row => row !== record);
      await this.write(dataRoot, saved);
      await hooks.retire(record.capabilities);
      await this.unload(entries);
      for (const entry of entries) { entry.parent.remove(entry.options.id); this.managed.delete(entry.id); }
    });
  }
  private async prepareGeneration(record: Replacement, hooks: PluginReloadHooks, previous = false) {
    if (!hooks.prepare) return;
    const directory = previous ? record.previousDirectory : record.directory;
    if (!directory) throw new Error('插件运行版本缺少上一代目录');
    await hooks.prepare(directory);
  }
  private async restorePrevious(dataRoot: string, record: Replacement, entries: Entry[], hooks: PluginReloadHooks, pending = false) {
    await hooks.retire(record.capabilities);
    await this.unload(entries);
    await this.prepareGeneration(record, hooks, true);
    await this.mount(entries, record.entries.map(row => row.previous), pending);
    if (!pending) this.verify(entries, record.previousCapabilities, hooks);
    for (const row of record.entries) row.current = row.previous;
    record.capabilities = [...record.previousCapabilities];
    if (record.previousDirectory) record.directory = record.previousDirectory;
    await this.save(dataRoot, record);
  }
  private async restoreEntries(dataRoot: string, hooks: PluginReloadHooks) {
    if (this.closed) throw new Error('插件更新器正在关闭');
    const saved = await this.read(dataRoot);
    if (!saved.plugins.length) return;
    const restored: Array<{ record: Replacement; entries: Entry[] }> = [];
    for (const record of saved.plugins) {
      if (record.managed) {
        // A package explicitly installed/disabled through the profile supersedes the initialization-owned entry.
        if ([...this.loader().entries()].some(entry => entry.options.name === record.packageName)) continue;
        const entries: Entry[] = [];
        try {
          await this.prepareGeneration(record, hooks);
          for (const row of record.entries) {
            if (this.isolatedRunner) {
              const config = hooks.configuration?.(record.packageName);
              const handle = await this.isolatedRunner.mount({
                id: row.id,
                packageName: record.packageName,
                directory: record.directory,
                filename: row.current,
                capabilities: record.capabilities,
                config,
              });
              const entry = this.makeIsolatedEntry(handle, record.capabilities, config);
              entries.push(entry); this.managed.add(entry.id);
              continue;
            }
            await this.loader().root.create({ id: row.id, name: row.current } as Parameters<Loader['create']>[0]);
            const entry = this.loader().resolve(row.id);
            entries.push(entry); this.managed.add(entry.id);
            if (!entry.fiber) throw new Error(`后台入口未加载：${row.id}`);
            await entry.fiber.await();
            if (![FiberState.ACTIVE, FiberState.PENDING].includes(entry.fiber.state as 0 | 2)) throw new Error(`后台入口未就绪：${row.id}`);
          }
          restored.push({ record, entries });
        } catch (cause) {
          if (record.previousDirectory && entries.length === record.entries.length) {
            try {
              await this.restorePrevious(dataRoot, record, entries, hooks, true);
              restored.push({record, entries});
              this.ctx.logger.error(new Error('保存的后台版本无法加载，已恢复上一个版本', {cause}));
              continue;
            } catch (recovery) { cause = new AggregateError([cause, recovery], '后台恢复失败'); }
          }
          await hooks.retire(record.capabilities);
          for (const row of record.entries) {
            const entry = [...this.loader().entries()].find(entry => entry.id === row.id) ?? this.isolatedSyntheticEntries.get(row.id);
            if (entry) { await this.unload([entry]); entry.parent.remove(entry.options.id); this.managed.delete(entry.id); }
          }
          this.ctx.logger.error(new Error('便笺后台恢复未完成，可重新初始化修复；其他便笺继续运行', { cause }));
        }
        continue;
      }
      const available = [...this.loader().entries()];
      const matches = record.entries.every(row => available.some(entry => entry.id === row.id && entry.ctx.baseUrl === row.baseUrl
        && [row.original, row.current].includes(entry.options.name)));
      if (!matches) continue; // A deliberate profile/package change supersedes an old override.
      const entries = this.entries(record.entries.map(row => row.id));
      this.assertIsolated(entries);
      await this.unload(entries);
      try {
        await this.prepareGeneration(record, hooks);
        await this.mount(entries, record.entries.map(row => row.current), true);
      }
      catch (cause) {
        await this.restorePrevious(dataRoot, record, entries, hooks, true);
        this.ctx.logger.error(new Error('保存的后台版本无法加载，已恢复上一个版本', { cause }));
      }
      restored.push({ record, entries });
    }
    this.stopRestore?.();
    this.pendingEntryRestoreCount = 0;
    if (!restored.length) return;
    const pending = new Set(restored);
    this.pendingEntryRestoreCount = pending.size;
    let stop = () => {};
    const check = () => {
      if (this.closed) return;
      for (const restored of pending) {
        if (restored.entries.some(entry => entry.fiber && unsettled.includes(entry.fiber.state))) continue;
        pending.delete(restored);
        this.pendingEntryRestoreCount = pending.size;
        void this.lanes.run('reload', async () => {
          if (this.closed) return;
          const { record, entries } = restored;
          try {
            await Promise.all(entries.map(entry => entry.fiber?.await()));
            this.verify(entries, record.capabilities, hooks);
          } catch (cause) {
            if (record.managed && !record.previousDirectory) {
              await hooks.retire(record.capabilities);
              await this.unload(entries);
              for (const entry of entries) { entry.parent.remove(entry.options.id); this.managed.delete(entry.id); }
              this.ctx.logger.error(new Error('便笺后台启动未完成，可重新初始化修复', { cause }));
              return;
            }
            try {
              await this.restorePrevious(dataRoot, record, entries, hooks);
            } catch (recovery) { throw new AggregateError([cause, recovery], '插件运行版本恢复失败'); }
            this.ctx.logger.error(new Error('新版插件启动失败，已恢复上一个版本', { cause }));
          }
        }).catch(error => this.ctx.logger.error(error));
      }
      if (!pending.size) stop();
    };
    stop = this.ctx.on('internal/status', check, { global: true });
    this.stopRestore = stop;
    check();
  }
  async close() {
    this.closed = true;
    this.stopping.abort();
    this.stopRestore?.();
    this.stopOwnedRestore?.();
    this.pendingOwnedRestoreCount = 0;
    this.pendingEntryRestoreCount = 0;
    await this.lanes.drain();
    this.stopRestore?.();
    this.stopOwnedRestore?.();
    const entries = this.managed.size
      ? [
          ...[...this.loader().entries()].filter(entry => this.managed.has(entry.id)),
          ...[...this.isolatedSyntheticEntries.values()].filter(entry => this.managed.has(entry.id)),
        ]
      : [];
    await this.unload(entries);
    for (const entry of entries) entry.parent.remove(entry.options.id);
    await this.isolatedRunner?.close();
    this.isolatedHandles.clear();
    this.isolatedSyntheticEntries.clear();
    this.managed.clear();
  }
}
