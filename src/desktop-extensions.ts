import { resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { satisfies } from 'semver';
import { contained } from './git-source';
import { bindDesktopExtensionPeers, copyDesktopExtension, prepareDesktopExtension, readDesktopExtension, stageDesktopExtension, type DesktopExtensionPublication } from './desktop-extension-publication';
import type { PluginInstallInput, PluginInstallation } from './plugin-reload';
import type { ProviderRequirements } from './provider-requirements';

export interface DesktopExtensionSource { path: string; providerDependency?: true; source?: string }
export interface ManagedPluginExportCandidate {
  packageName: string;
  directory: string;
  entry: string;
  capabilities: string[];
}
export interface DesktopExtensionCapabilities {
  dataRoot: string;
  hostAnchor: string;
  install(input: PluginInstallInput, signal?: AbortSignal): Promise<PluginInstallation>;
  release(dataRoot: string, ownerId: string): Promise<void>;
  installed(dataRoot: string, ownerId?: string): Promise<PluginInstallation[]>;
  managed?(dataRoot: string): Promise<ManagedPluginExportCandidate[]>;
  /** Scoped candidates acquire note ownership only when that note activates. */
  registerEmbedded?(directory: string, source?: string, desktopId?: string): Promise<() => void>;
}

/** Desktop packages own references to native DSH entries, never a second loader. */
export class DesktopExtensions {
  constructor(private readonly host: DesktopExtensionCapabilities) {}

  async install(root: string, sources: readonly DesktopExtensionSource[], desktopId: string, signal?: AbortSignal,
    authorize?: (packages: readonly DesktopExtensionPublication[]) => Promise<void>) {
    // Validate every package before any entry can execute.
    const packages = await Promise.all(sources.map(async source => {
      const directory = await contained(root, source.path);
      return { directory, receipt: await readDesktopExtension(directory), source };
    }));
    if (new Set(packages.map(item => item.receipt.packageName)).size !== packages.length)
      throw Error('桌面不能重复声明同一个后台包');
    const runtimes = [];
    for (const item of packages) {
      signal?.throwIfAborted();
      const runtime = await stageDesktopExtension(item.directory, {dataRoot: this.host.dataRoot, hostAnchor: this.host.hostAnchor});
      if (runtime.integrity !== item.receipt.integrity) throw Error('桌面后台在校验后发生变化，请重新导入');
      runtimes.push({...runtime, source: item.source});
    }
    signal?.throwIfAborted();
    await authorize?.(runtimes);
    const unregister: Array<() => void> = [];
    try {
      for (const runtime of runtimes) {
        signal?.throwIfAborted();
        if (runtime.source.providerDependency) {
          if (!this.host.registerEmbedded) throw Error('当前宿主不支持便笺 Provider 依赖');
          unregister.push(await this.host.registerEmbedded(runtime.directory, runtime.source.source, desktopId));
        } else await this.host.install({dataRoot: this.host.dataRoot, ownerId: desktopId,
          packageName: runtime.packageName, directory: runtime.directory, entry: runtime.entry,
          capabilities: runtime.capabilities, integrity: runtime.integrity}, signal);
      }
    } catch (error) { for (const stop of unregister) stop(); throw error; }
    return () => { for (const stop of unregister.splice(0)) stop(); };
  }

  async verify(root: string, sources: readonly DesktopExtensionSource[], desktopId: string, options: { allowUnmanaged?: boolean } = {}) {
    const installed = await this.host.installed(this.host.dataRoot, desktopId);
    // Provider snapshots are portable candidates; a later shared upgrade need not rewrite the author tree.
    const expected = await Promise.all(sources.filter(source => !source.providerDependency).map(async source => readDesktopExtension(await contained(root, source.path))));
    // Explicit source-project binding may retain a backend loaded by local DSH config.
    // Validate its distributable bytes without inventing a managed installation.
    if (options.allowUnmanaged && !installed.length) return;
    if (expected.length !== installed.length || expected.some(receipt => !installed.some(item => item.packageName === receipt.packageName && item.integrity === receipt.integrity)))
      throw Error('桌面后台安装记录缺失或作者版本尚未安装，不能导出不完整的桌面');
  }

  release(desktopId: string) { return this.host.release(this.host.dataRoot, desktopId); }

  async export(
    desktopId: string,
    target: string,
    noteIds: readonly string[] = [],
    requirements: readonly ProviderRequirements[] = [],
    requiredCapabilities: readonly string[] = [],
  ): Promise<{extensions: DesktopExtensionSource[]; files: string[]; coveredCapabilities: string[]}> {
    const installed = new Map((await this.host.installed(this.host.dataRoot, desktopId)).map(item => [item.packageName, {item, providerDependency: false}]));
    for (const noteId of new Set(noteIds)) for (const item of await this.host.installed(this.host.dataRoot, `note:${noteId}`)) {
      if (item.provider && !installed.has(item.packageName)) installed.set(item.packageName, {item, providerDependency: true});
    }
    const covered = new Set([...installed.values()].flatMap(({item}) => item.capabilities));
    const managedExports = new Map<string, ManagedPluginExportCandidate>();
    if (requiredCapabilities.some(capability => !covered.has(capability))) {
      const allManaged = await this.host.installed(this.host.dataRoot);
      for (const capability of requiredCapabilities) {
        if (covered.has(capability)) continue;
        const matches = allManaged.filter(item => item.provider && item.capabilities.includes(capability));
        if (matches.length === 1) {
          const match = matches[0]!;
          if (!installed.has(match.packageName)) installed.set(match.packageName, {item: match, providerDependency: true});
          for (const name of match.capabilities) covered.add(name);
        }
      }
      if (requiredCapabilities.some(capability => !covered.has(capability)) && this.host.managed) {
        const reloadManaged = await this.host.managed(this.host.dataRoot);
        for (const capability of requiredCapabilities) {
          if (covered.has(capability)) continue;
          const matches = reloadManaged.filter(item => item.capabilities.includes(capability));
          if (matches.length === 1) {
            const match = matches[0]!;
            if (!installed.has(match.packageName) && !managedExports.has(match.packageName)) {
              managedExports.set(match.packageName, match);
            }
            for (const name of match.capabilities) covered.add(name);
          }
        }
      }
    }
    for (const required of requirements) for (const [name, requirement] of Object.entries(required)) {
      const item = installed.get(name)?.item;
      if (!item) throw Error(`便笺 Provider 安装记录缺失，不能导出不完整的桌面：${name}`);
      const version = item.provider?.version ?? (await bindDesktopExtensionPeers(item.directory, this.host.hostAnchor)).version;
      if (!satisfies(version, requirement.range)) throw Error(`桌面 Provider 运行版本不满足便笺声明：${name} ${requirement.range}`);
    }
    const extensions: DesktopExtensionSource[] = [], files: string[] = [];
    for (const [index, {item, providerDependency}] of [...installed.values()].entries()) {
      const path = providerDependency ? `extensions/provider-${createHash('sha256').update(item.packageName).digest('hex').slice(0, 16)}` : `extensions/backend-${index + 1}`;
      const receipt = await copyDesktopExtension(item.directory, resolve(target, path));
      if (receipt.integrity !== item.integrity) throw Error(`后台运行版本与导出制品不一致：${item.packageName}`);
      extensions.push({path, ...(providerDependency ? {providerDependency: true as const, ...(item.provider?.source ? {source: item.provider.source} : {})} : {})});
      files.push(`${path}/worka-extension.json`, ...Object.keys(receipt.files).map(file => `${path}/${file}`));
      for (const name of receipt.capabilities) covered.add(name);
    }
    for (const candidate of managedExports.values()) {
      const path = `extensions/provider-${createHash('sha256').update(candidate.packageName).digest('hex').slice(0, 16)}`;
      const destination = resolve(target, path);
      const hasManifest = await lstat(resolve(candidate.directory, 'worka-extension.json')).then(info => info.isFile(), () => false);
      let receipt: DesktopExtensionPublication;
      if (hasManifest) {
        receipt = await copyDesktopExtension(candidate.directory, destination);
      } else {
        await prepareDesktopExtension(candidate.directory, destination, { entry: candidate.entry, capabilities: candidate.capabilities });
        receipt = await readDesktopExtension(destination);
      }
      extensions.push({ path, providerDependency: true as const });
      files.push(`${path}/worka-extension.json`, ...Object.keys(receipt.files).map(file => `${path}/${file}`));
      for (const name of receipt.capabilities) covered.add(name);
    }
    return {extensions, files, coveredCapabilities: [...covered].sort()};
  }
}
