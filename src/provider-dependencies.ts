import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { satisfies, lt } from 'semver';
import type { RepositoryCheckout } from './github-repository';
import { parseNotePublication } from './note-publication';
import { declaredHostRequirements, assertInstalledHost, MissingHostCapabilitiesError, type InstalledHostCapabilities } from './host-requirements';
import { readDesktopExtension, bindDesktopExtensionPeers, stageDesktopExtension, type DesktopExtensionPublication } from './desktop-extension-publication';
import { parseProviderSource, type ProviderRequirements } from './provider-requirements';
import type { PluginInstallation, PluginInstallInput } from './plugin-reload';
import { SerialLanes } from './execution/serial-lanes';
import { noteSourceCapabilities } from './updates/publication-source';

export class ProviderDependencyError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'ProviderDependencyError'; }
}
export class ProviderPlanChangedError extends ProviderDependencyError {
  constructor(message = '便笺后台依赖计划已变化，请重新准备更新') { super(message); this.name = 'ProviderPlanChangedError'; }
}
export interface ProviderPlan {
  packageName: string; range: string; version: string; source?: string; integrity: string; requirementSource?: string;
  action: 'reuse' | 'install' | 'upgrade'; consumers: string[];
}
interface ProviderNote { id: string; desktopId?: string; codeVersion?: string | null; activeDirectory?: unknown; activeOutput?: unknown }
interface ProviderHost {
  dataRoot: string; packageRoot: string; checkout: RepositoryCheckout;
  installed(): Promise<PluginInstallation[]>;
  managed?(): Promise<Array<{ packageName: string; directory: string; capabilities: string[] }>>;
  install(input: PluginInstallInput, signal?: AbortSignal): Promise<PluginInstallation>;
  retain(ownerId: string, activation?: string): Promise<void>;
  note(id: string): Promise<ProviderNote | undefined>;
  notes(): Promise<ProviderNote[]>;
  capabilities: InstalledHostCapabilities;
}
type Candidate = { receipt: DesktopExtensionPublication; directory: string; source?: string };
const owner = (id: string) => `note:${id}`;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Note ownership and one fixed candidate. Package bytes and lifecycle stay in the existing installers. */
export class ProviderDependencies {
  private readonly lanes = new SerialLanes();
  private readonly approved = new AsyncLocalStorage<ProviderPlan[]>();
  private readonly checkouts = new AsyncLocalStorage<RepositoryCheckout>();
  private readonly embedded = new Set<Candidate & { desktopId?: string }>();
  constructor(private readonly host: ProviderHost) {}

  list() { return this.host.installed(); }
  withPlan<T>(plan: ProviderPlan[], operation: () => Promise<T>): Promise<T> { return this.approved.run(plan, operation); }
  withCheckout<T>(checkout: RepositoryCheckout, operation: () => Promise<T>): Promise<T> { return this.checkouts.run(checkout, operation); }
  private readInstalled(directory: string) { return bindDesktopExtensionPeers(directory, resolve(this.host.packageRoot, 'package.json')); }
  async registerEmbedded(directory: string, source?: string, desktopId?: string): Promise<() => void> {
    if (source) source = parseProviderSource(source).source;
    const candidate = { directory, receipt: await this.readInstalled(directory), source, desktopId };
    this.embedded.add(candidate);
    return () => { this.embedded.delete(candidate); };
  }
  private async download(source: string, signal?: AbortSignal): Promise<Candidate> {
    const parsed = parseProviderSource(source);
    return this.lanes.run(parsed.source, async () => {
      signal?.throwIfAborted();
      const parent = resolve(this.host.dataRoot, 'provider-sources');
      const cached = resolve(parent, createHash('sha256').update(parsed.source).digest('hex'));
      try { return { directory: cached, receipt: await readDesktopExtension(cached), source: parsed.source }; }
      catch (error) { if (!missing(error)) throw error; }
      await mkdir(parent, { recursive: true });
      const temporary = resolve(parent, `.download-${randomUUID()}`);
      try {
        const checkout = await (this.checkouts.getStore() ?? this.host.checkout)(parsed.source, temporary, undefined, signal);
        if (checkout.source.commit.toLowerCase() !== parsed.commit) throw Error('Provider 下载结果与固定提交不一致');
        const staged = await stageDesktopExtension(checkout.root, { dataRoot: this.host.dataRoot, hostAnchor: resolve(this.host.packageRoot, 'package.json') });
        // Cache only the verified publication, never a checkout or private repository metadata.
        const { copyDesktopExtension } = await import('./desktop-extension-publication');
        const copy = resolve(parent, `.verified-${randomUUID()}`);
        try {
          await copyDesktopExtension(staged.directory, copy);
          await rename(copy, cached);
        } finally { await rm(copy, { recursive: true, force: true }); }
        return { directory: staged.directory, receipt: staged, source: parsed.source };
      } finally { await rm(temporary, { recursive: true, force: true }); }
    });
  }
  private assertSource(installed: PluginInstallation, source: string) {
    if (installed.provider?.source && parseProviderSource(installed.provider.source).repository !== parseProviderSource(source).repository)
      throw Error(`Provider ${installed.packageName} 已绑定另一来源，不能隐式换源`);
  }
  private check(candidate: Candidate, packageName: string, range: string, installed?: PluginInstallation) {
    const receipt = candidate.receipt;
    if (receipt.packageName !== packageName || !satisfies(receipt.version, range)) throw Error(`Provider 制品不满足 ${packageName} ${range}`);
    if (!installed || installed.integrity === receipt.integrity) return;
    if (!installed.provider) throw Error(`Provider ${packageName} 由已有桌面或外部安装固定，不能隐式替换`);
    if (lt(receipt.version, installed.provider.version)) throw Error(`Provider ${packageName} 不能隐式降级，请使用明确的回退操作`);
    if (installed.provider.dataVersion !== receipt.dataVersion) throw Error(`Provider ${packageName} 需要数据迁移，不能直接升级`);
    const claims = installed.provider.claims;
    const conflicts = claims.filter(claim => !satisfies(receipt.version, claim.range)).map(claim => `${claim.ownerId} (${claim.range})`);
    for (const id of installed.owners) if (!claims.some(claim => claim.ownerId === id)) conflicts.push(id);
    if (conflicts.length) throw Error(`Provider ${packageName} 与现有使用者冲突：${conflicts.join('、')}`);
  }
  private async candidate(packageName: string, range: string, source: string, installed: PluginInstallation[], signal?: AbortSignal, candidates: Candidate[] = []): Promise<Candidate> {
    source = parseProviderSource(source).source;
    const previous = installed.find(item => item.packageName === packageName);
    if (previous) {
      this.assertSource(previous, source);
      const receipt = await this.readInstalled(previous.directory);
      if (receipt.packageName !== packageName || receipt.integrity !== previous.integrity
        || previous.provider && (receipt.version !== previous.provider.version || receipt.dataVersion !== previous.provider.dataVersion))
        throw Error(`Provider ${packageName} 的已安装制品与安装记录不一致`);
      // The installed bytes and generation are already verified. Missing remote
      // provenance (e.g. a bundled desktop provider) must not block reactivation.
      if (satisfies(receipt.version, range))
        return { directory: previous.directory, receipt, source: previous.provider?.source };
    }
    const embedded = candidates.find(item => item.receipt.packageName === packageName && satisfies(item.receipt.version, range)
      && (!item.source || parseProviderSource(item.source).repository === parseProviderSource(source).repository));
    if (embedded) { this.check(embedded, packageName, range, previous); return embedded; }
    const result = await this.download(source, signal);
    this.check(result, packageName, range, previous);
    return result;
  }
  async plan(requirements: ProviderRequirements = {}, signal?: AbortSignal): Promise<ProviderPlan[]> {
    try {
      const installed = await this.host.installed(), result: ProviderPlan[] = [];
      for (const [packageName, requirement] of Object.entries(requirements)) {
        const candidate = await this.candidate(packageName, requirement.range, requirement.source, installed, signal);
        const previous = installed.find(item => item.packageName === packageName);
        result.push({ packageName, range: requirement.range, requirementSource: requirement.source, version: candidate.receipt.version, source: candidate.source, integrity: candidate.receipt.integrity,
          action: previous?.integrity === candidate.receipt.integrity ? 'reuse' : previous ? 'upgrade' : 'install', consumers: previous?.owners ?? [] });
      }
      return result;
    } catch (cause) { throw new ProviderDependencyError(cause instanceof Error ? cause.message : String(cause), { cause }); }
  }
  private async attach(candidate: Candidate, noteId: string, activation: string, range: string, signal?: AbortSignal) {
    const runtime = await stageDesktopExtension(candidate.directory, { dataRoot: this.host.dataRoot, hostAnchor: resolve(this.host.packageRoot, 'package.json') });
    return this.host.install({ dataRoot: this.host.dataRoot, packageName: runtime.packageName, directory: runtime.directory,
      entry: runtime.entry, capabilities: runtime.capabilities, integrity: runtime.integrity, ownerId: owner(noteId),
      provider: { version: runtime.version, source: candidate.source, dataVersion: runtime.dataVersion,
        claim: { ownerId: owner(noteId), activation, range } } }, signal);
  }
  /** Restore only the committed owner's verified installed providers; never install or admit sources. */
  async restore(noteId: string, activation: string, directory: string) {
    try {
      const contents = await readFile(resolve(directory, 'worka-note.json'), 'utf8').catch(error => { if (missing(error)) return undefined; throw error; });
      const definition = contents === undefined ? undefined : parseNotePublication(JSON.parse(contents));
      const installed = await this.host.installed();
      if ((await this.host.note(noteId))?.codeVersion !== activation) throw Error('便笺版本已变化，不能恢复后台');
      for (const [packageName, { range }] of Object.entries(definition?.providers ?? {})) {
        const item = installed.find(value => value.packageName === packageName);
        if (!item?.provider?.claims.some(claim => claim.ownerId === owner(noteId) && claim.activation === activation && claim.range === range))
          throw Error(`Provider ${packageName} 没有该版本的已提交引用，需要重新安装便笺`);
        const receipt = await this.readInstalled(item.directory);
        if (receipt.packageName !== packageName || receipt.integrity !== item.integrity || receipt.version !== item.provider.version
          || receipt.dataVersion !== item.provider.dataVersion || !satisfies(receipt.version, range))
          throw Error(`Provider ${packageName} 的已安装制品与安装记录不一致`);
      }
      assertInstalledHost(declaredHostRequirements(await noteSourceCapabilities(directory), definition?.prerequisites?.map(item => item.name)), this.host.capabilities);
    } catch (cause) { throw new ProviderDependencyError(cause instanceof Error ? cause.message : String(cause), { cause }); }
  }
  /** Holds old and proposed requirements until the actual note publication decides which survives. */
  async acquire(noteId: string, activation: string, directory: string, output: string, signal?: AbortSignal, options: { requirePlan?: boolean; allowMissingHostCapabilities?: boolean } = {}): Promise<{ missingCapabilities: string[] } | void> {
    try {
      const contents = await readFile(resolve(directory, 'worka-note.json'), 'utf8').catch(error => { if (missing(error)) return undefined; throw error; });
      const definition = contents === undefined ? undefined : parseNotePublication(JSON.parse(contents));
      const requirements = definition?.providers ?? {}, installed = await this.host.installed();
      const note = await this.host.note(noteId), approved = this.approved.getStore();
      // Candidate updates require a pinned plan; authored edits still pass source/install admission.
      if (options.requirePlan && !approved) {
        const activeContents = typeof note?.activeDirectory === 'string' ? await readFile(resolve(note.activeDirectory, 'worka-note.json'), 'utf8').catch(error => { if (missing(error)) return undefined; throw error; }) : undefined;
        const active = activeContents === undefined ? {} : parseNotePublication(JSON.parse(activeContents)).providers ?? {};
        if (Object.entries(requirements).some(([name, requirement]) => active[name]?.range !== requirement.range || active[name]?.source !== requirement.source))
          throw new ProviderPlanChangedError();
      }
      const desktopId = note?.desktopId;
      const candidates = [...this.embedded].filter(item => item.desktopId === desktopId);
      const pending: Array<{ candidate: Candidate; range: string }> = [];
      for (const [packageName, requirement] of Object.entries(requirements)) {
        const candidate = await this.candidate(packageName, requirement.range, requirement.source, installed, signal, candidates);
        const match = approved?.find(item => item.packageName === packageName);
        if (approved && (!match || match.integrity !== candidate.receipt.integrity || match.version !== candidate.receipt.version || match.range !== requirement.range
          || match.requirementSource !== requirement.source || match.source !== candidate.source))
          throw new ProviderPlanChangedError(`Provider ${packageName} 的安装计划已变化，请重新准备更新`);
        pending.push({ candidate, range: requirement.range });
      }
      // Check the entire pinned plan before any host-process installation.
      for (const { candidate, range } of pending) await this.attach(candidate, noteId, activation, range, signal);
      const declared = await noteSourceCapabilities(directory);
      const requiredHost = declaredHostRequirements(declared, definition?.prerequisites?.map(item => item.name));
      const managedList = requiredHost?.capabilities.length && this.host.managed ? await this.host.managed() : [];
      for (const capability of requiredHost?.capabilities ?? []) {
        if (pending.some(entry => entry.candidate.receipt.capabilities.includes(capability))) continue;
        const matches = candidates.filter(entry => entry.receipt.capabilities.includes(capability));
        if (matches.length === 1) {
          const embedded = matches[0]!;
          const existing = installed.find(item => item.packageName === embedded.receipt.packageName);
          if (this.host.capabilities.has(capability)) {
            const canUpgradeInstalled = Boolean(existing?.provider && !lt(embedded.receipt.version, existing.provider.version));
            let canUpgradeManaged = false;
            if (!existing) {
              const managedMatch = managedList.find(item => item.packageName === embedded.receipt.packageName);
              if (managedMatch) {
                const pkg = JSON.parse(await readFile(resolve(managedMatch.directory, 'package.json'), 'utf8').catch(() => '{}'));
                canUpgradeManaged = typeof pkg.version === 'string' && !lt(embedded.receipt.version, pkg.version);
              }
            }
            if (!canUpgradeInstalled && !canUpgradeManaged) continue;
          }
          this.check(embedded, embedded.receipt.packageName, '*', existing);
          await this.attach(embedded, noteId, activation, '*', signal);
          pending.push({ candidate: embedded, range: '*' });
          continue;
        }
        const existingCapProvider = installed.find(item => item.provider && item.capabilities.includes(capability));
        if (existingCapProvider?.provider && !pending.some(entry => entry.candidate.receipt.packageName === existingCapProvider.packageName)) {
          const receipt = await this.readInstalled(existingCapProvider.directory);
          const candidate: Candidate = { directory: existingCapProvider.directory, receipt, source: existingCapProvider.provider.source };
          try {
            await this.attach(candidate, noteId, activation, '*', signal);
            pending.push({ candidate, range: '*' });
          } catch (error) {
            if (!this.host.capabilities.has(capability)) throw error;
          }
        }
      }
      try {
        assertInstalledHost(requiredHost, this.host.capabilities);
      } catch (error) {
        if (options.allowMissingHostCapabilities && error instanceof MissingHostCapabilitiesError) {
          return { missingCapabilities: [...error.capabilities] };
        }
        throw error;
      }
    } catch (cause) {
      try { await this.settle(noteId); } catch (cleanup) { throw new ProviderDependencyError('Provider 依赖准备失败且引用清理未完成', { cause: new AggregateError([cause, cleanup]) }); }
      if (cause instanceof ProviderPlanChangedError) throw cause;
      throw new ProviderDependencyError(cause instanceof Error ? cause.message : String(cause), { cause });
    }
  }
  async settle(noteId: string) { await this.host.retain(owner(noteId), (await this.host.note(noteId))?.codeVersion ?? undefined); }
  release(noteId: string) { return this.host.retain(owner(noteId)); }
  async recover() {
    const notes = new Map((await this.host.notes()).map(note => [owner(note.id), note.codeVersion ?? undefined]));
    const owners = new Set((await this.host.installed()).flatMap(item => item.provider?.claims.map(claim => claim.ownerId) ?? []));
    for (const id of owners) if (id.startsWith('note:')) await this.host.retain(id, notes.get(id));
  }
  /** Explicit independent update preserves ownership; only a new manual installation gains a manual claim. */
  async installSource(packageName: string, source: string, signal?: AbortSignal): Promise<PluginInstallation> {
    return this.installCandidate(packageName, await this.download(source, signal), signal);
  }
  async installDirectory(packageName: string, directory: string, signal?: AbortSignal): Promise<PluginInstallation> {
    return this.installCandidate(packageName, { directory, receipt: await this.readInstalled(directory) }, signal);
  }
  private async installCandidate(packageName: string, candidate: Candidate, signal?: AbortSignal): Promise<PluginInstallation> {
    const installed = (await this.host.installed()).find(item => item.packageName === packageName);
    const source = candidate.source;
    if (installed && source) this.assertSource(installed, source);
    if (installed?.provider?.source && !source && installed.integrity !== candidate.receipt.integrity)
      throw Error('已绑定远程来源的 Provider 需要使用固定来源更新');
    this.check(candidate, packageName, '*', installed);
    const runtime = await stageDesktopExtension(candidate.directory, { dataRoot: this.host.dataRoot, hostAnchor: resolve(this.host.packageRoot, 'package.json') });
    const claim = installed?.provider?.claims[0] ?? { ownerId: `manual:${packageName}`, activation: 'manual', range: '*' };
    const ownerId = claim.ownerId;
    return this.host.install({ dataRoot: this.host.dataRoot, packageName, directory: runtime.directory, entry: runtime.entry,
      capabilities: runtime.capabilities, integrity: runtime.integrity, ownerId,
      provider: { version: runtime.version, source: candidate.source, dataVersion: runtime.dataVersion,
        claim } }, signal);
  }
}
