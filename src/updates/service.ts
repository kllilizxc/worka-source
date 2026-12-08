import { assertBackupSpace, recordFinishedRound, retainUpdateArtifacts } from './disk-retention';
import { offerCompatibilityUpgrade } from '../compatibility-upgrade';
import { readNotePublication } from '../note-publication';
import { ManualHostUpdates } from './host-update';
import { abortableLookup } from './abortable-lookup';
import { snapshotSource, sourceFingerprint } from './source-tree';
import { bundledOfficial, officialCache } from './official';
import {
  directoryNoteSourceHash,
  noteSourceCapabilities,
  publicationConfig,
  readInstalledNoteSource,
  resolveInstalledNoteSource,
  sameInstalledSourceIdentity,
  updateNoteSource,
  type InstalledNoteSource,
} from './publication-source';
import { ConnectionCompatibilityError } from './capability-retirement';
import { pluginOrigin, recordImportedPluginSource, type PluginOrigin } from './plugin-receipt';
import { desktopManagedPackage } from '../desktop-host';
import { writeFileAtomic } from '../atomic-file';
import { gitVersionRelation } from './git-version';
import { readRemoteNoteSourceHashes } from './note-revision';
import { updatePresentation } from './presentation';
import { queuedEntry, sameUpdateTarget } from './rows';
import { installedPlugins } from './plugins';
import { parseProviderSource } from '../provider-requirements';
import type { PluginInstallation } from '../plugin-reload';
import { ProviderDependencyError, ProviderPlanChangedError, type ProviderPlan } from '../provider-dependencies';
import { providerPlanIdentity, readProviderRequirements } from './provider-plan';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isPrivateSourcePath, publicationFile } from '../note-publication';
import { installMascotPack, listMascotPacks, readInstalledMascotPack, readMascotPackSource } from '../mascot-packs';
import { parseMascotPackManifest } from '../shared/mascot/pack';
import { withRepositoryCache } from './git-cache';
import { mergeUpdate } from '../../skills/workbench/scripts/merge-update.mjs';
import type { Caller } from '../application/contracts';
import { SerialLanes } from '../execution/serial-lanes';
import { RevisionConflictError } from '../core/store-errors';
import type { NoteRecord, RecordSnapshot, SubscriptionEvent } from '../core/types';
import type { UpdatesCapabilities } from './capabilities';
import { highestReleaseTag } from '../git-source';
import { allowedRepository, command, gitHead, gitReleaseHead, newerVersion, validateConfig } from './sources';
import type { PendingUpdatePermissions, RemoteUpdateCache, RemoteUpdateFact, RepositorySource, UpdateCheckError, UpdateConfig, UpdateEntry, UpdateItem, UpdateRound, UpdateState, UpdateView } from './types';
import { CloudControlError } from '../cloud-control';

class UpdatePermissionRequiredError extends Error {
  constructor(readonly permissions: PendingUpdatePermissions) {
    super(`新版请求新增权限（${[...permissions.capabilities, ...permissions.providers.map(p => p.packageName)].join('、')}），请确认后继续`);
    this.name = 'UpdatePermissionRequiredError';
  }
}

const STATE = 'updates:state';
const REMOTE = 'updates:remote';
const LEGACY_AVAILABLE = 'updates:available';
const CONFIG = 'updates:config';
const HOST_RECEIPT = 'updates:installed:worka';
type HostReceipt = { version: string; pendingNotes?: boolean; pendingCheck?: boolean; checkSessionId?: string };
const INTERVAL = 6 * 60 * 60 * 1000;

const emptyConfig = (): UpdateConfig => ({ registry: '', packageName: '', github: '', workaRepository: '', repositories: {} });
const emptyRemote = (): RemoteUpdateCache => ({ facts: {} });
const terminal = (item: UpdateEntry) => ['completed', 'failed'].includes(item.status);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function resumeRound(round: UpdateRound) {
  for (const item of round.items) {
    if (item.status !== 'paused') continue;
    item.status = item.pendingPermissions ? 'needs-input' : 'queued';
    delete item.detail;
  }
  round.paused = false;
  round.phase = 'active';
}

export function itemSourceKey(item: Pick<UpdateItem, 'kind' | 'official' | 'source' | 'template'>): string {
  if (item.official) return `official:${item.official.key}`;
  if (!item.source) return 'no-source';
  return JSON.stringify([item.kind, item.source.repository, item.source.ref ?? '', !!item.source.pinned, !!item.source.trackTags, item.template ?? '.']);
}

async function assertCandidateSource(directory: string, item: UpdateItem) {
  const actual = await readInstalledNoteSource(directory);
  if (!sameInstalledSourceIdentity(actual, updateNoteSource(item))) throw new Error('候选来源与固定目标不一致');
}

function pinnedNoteTarget(item: UpdateItem, config: UpdateConfig): string | undefined {
  if (!item.source?.pinned) return undefined;
  const ref = item.source.ref ?? '';
  if (/^[a-f0-9]{40,64}$/i.test(ref)) return ref;
  if (!config.repositories[item.id] && item.publication && /^[a-f0-9]{40,64}$/i.test(item.current ?? '')) return item.current;
  return undefined;
}

export function deriveUpdateItem(original: UpdateItem, config: UpdateConfig, remote: RemoteUpdateCache, checkError?: UpdateCheckError): UpdateItem {
  const item = structuredClone(original);
  if (desktopManagedPackage(item.plugin?.packageName ?? '')) {
    item.status = 'no-source';
    if (item.plugin) item.plugin.hostManaged = true;
    item.error = '内置组件随 Worka App 更新';
    delete item.target;
    return item;
  }
  const sourceKey = itemSourceKey(item);
  const fact = remote.facts[item.id];
  const validFact = fact && fact.sourceKey === sourceKey ? fact : undefined;
  const validError = checkError && checkError.sourceKey === sourceKey ? checkError : undefined;
  if (item.kind === 'plugin') {
    if (item.plugin?.managedProvider) { delete item.target; return item; }
    if (!item.source || !item.plugin?.originCommit) return item;
    if (item.source.pinned) {
      item.target = item.plugin.originCommit;
      item.versionRelation = 'same';
      item.status = 'current';
      return item;
    }
    if (validError) { item.checkedAt = validError.checkedAt; item.status = 'unknown'; item.error = validError.error; delete item.target; return item; }
    if (!validFact) return item;
    item.checkedAt = validFact.checkedAt;
    item.target = validFact.target;
    if (item.plugin.originCommit === validFact.target) {
      item.versionRelation = 'same';
      item.status = 'current';
      delete item.error;
      return item;
    }
    if (validFact.checkedCommit !== item.plugin.originCommit) return item;
    item.versionRelation = validFact.versionRelation;
    item.status = validFact.versionRelation === 'behind' ? 'available' : validFact.versionRelation === 'diverged' ? 'diverged' : 'current';
    if (validFact.versionRelation === 'diverged') item.error = '后台安装来源与跟踪分支已分叉，请先核对历史';
    else delete item.error;
    return item;
  }
  if (item.kind === 'mascot') {
    if (['no-source', 'unknown', 'failed'].includes(item.status)) return item;
    if (item.source?.pinned && item.current && (!item.source.ref || item.source.ref === item.current)) {
      item.target = item.current;
      item.versionRelation = 'same';
      item.status = 'current';
      delete item.error;
      return item;
    }
    if (validError) { item.checkedAt = validError.checkedAt; delete item.target; item.status = 'unknown'; item.error = validError.error; return item; }
    if (!validFact) return item;
    item.checkedAt = validFact.checkedAt;
    if (validFact.ref && item.source) item.source = { ...item.source, ref: validFact.ref };
    if (validFact.removedTag) item.removedTag = validFact.removedTag;
    item.target = validFact.target;
    if (item.current === validFact.target) {
      item.versionRelation = 'same';
      item.status = 'current';
      delete item.error;
      return item;
    }
    if (validFact.checkedCommit && item.current && validFact.checkedCommit !== item.current) {
      delete item.target;
      item.status = 'checking';
      return item;
    }
    item.versionRelation = validFact.versionRelation;
    item.status = validFact.versionRelation === 'behind' ? 'available' : (!item.source?.trackTags && validFact.versionRelation === 'diverged') ? 'diverged' : 'current';
    if (item.status === 'diverged') item.error = '本机与远端版本已分叉，请确认源设置';
    else delete item.error;
    return item;
  }
  if (['no-source', 'unknown', 'failed'].includes(item.status)) return item;
  const draftCustomized = validFact?.checkedCodeVersion === item.activeVersion && validFact?.draftCustomized === true;
  if (item.official) {
    if (validFact?.checkedAt ?? remote.checkedAt) item.checkedAt = validFact?.checkedAt ?? remote.checkedAt;
    const baseHash = item.installedSourceHash ?? item.current;
    const activeHash = item.activeSourceHash;
    if (activeHash && item.target && activeHash === item.target && !draftCustomized) {
      item.current = item.target;
      item.status = 'current';
      delete item.error;
      return item;
    }
    if ((activeHash && baseHash && activeHash !== baseHash) || draftCustomized) {
      item.customized = true;
    }
    item.status = item.current === item.target ? 'current' : 'available';
    delete item.error;
    return item;
  }
  const immediatePinned = pinnedNoteTarget(item, config);
  if (immediatePinned && immediatePinned === item.current) {
    item.target = immediatePinned;
    item.versionRelation = 'same';
    item.status = 'current';
    if (remote.checkedAt) item.checkedAt = remote.checkedAt;
    delete item.error;
    return item;
  }
  if (validError) {
    item.checkedAt = validError.checkedAt;
    delete item.target;
    item.status = 'unknown';
    item.error = validError.error;
    return item;
  }
  if (!validFact) return item;
  item.checkedAt = validFact.checkedAt;
  if (validFact.ref && item.source) item.source = { ...item.source, ref: validFact.ref };
  if (validFact.removedTag) item.removedTag = validFact.removedTag;
  item.target = validFact.target;
  const baseHash = item.installedSourceHash ?? validFact.baseSourceHash;
  const activeHash = item.activeSourceHash;
  if (item.current === validFact.target || (activeHash && validFact.targetSourceHash && activeHash === validFact.targetSourceHash && !draftCustomized)) {
    if (validFact.target) item.current = validFact.target;
    item.versionRelation = 'same';
    item.status = 'current';
    delete item.error;
    return item;
  }
  if ((activeHash && baseHash && activeHash !== baseHash) || draftCustomized) {
    item.customized = true;
  }
  if (validFact.checkedCommit && item.current && validFact.checkedCommit !== item.current) {
    delete item.target;
    item.status = 'checking';
    return item;
  }
  item.versionRelation = validFact.versionRelation;
  if (item.source?.trackTags && validFact.ref) {
    item.status = validFact.versionRelation === 'behind' ? 'available' : 'current';
    delete item.error;
    return item;
  }
  item.status = validFact.versionRelation === 'behind' ? 'available' : validFact.versionRelation === 'diverged' ? 'diverged' : 'current';
  if (validFact.versionRelation === 'diverged') item.error = '本机与远端版本已分叉，请确认源设置';
  else delete item.error;
  return item;
}

export class Updates {
  private driving?: Promise<void>;
  private driveAgain = false;
  private driveAbort?: AbortController;
  private readonly schedulerCaller: Caller = { kind: 'action' };
  private tail = new SerialLanes();
  private executing?: Promise<UpdateState>;
  private readonly pluginReloads = new Map<string, { source: string; abort: AbortController; job: Promise<{ completed: true; packageName: string; directory: string; capabilities: string[]; integrity: string }> }>();
  private readonly noteMetaCache = new Map<string, Promise<{ origin?: InstalledNoteSource; activeHash?: string }>>();
  private checking?: Promise<UpdateView>;
  private isChecking = false;
  private checkErrors = new Map<string, UpdateCheckError>();
  private configGeneration = 0;
  private timer?: ReturnType<typeof setInterval>;
  private pendingUpgradeCheck?: ReturnType<typeof setTimeout>;
  private checkAbort?: AbortController;
  private closed = false;
  private paused = false;
  private startedPolling = false;
  private dirtyCheck = false;
  private dirtyCheckAutoApply = false;
  private dirtyKick = false;
  private dirtyUpgradeCheck = false;
  private dirtyReconcileRequestId?: string;
  private packageRoot = '';
  private bundledDefaults = emptyConfig();
  private version = '';
  readonly host: ManualHostUpdates;
  private stopPluginUpdates?: () => Promise<void>;
  private stopEvents?: () => void;
  private stopTurns?: () => void;
  private activeExecutionRequestId?: string;

  constructor(private readonly app: UpdatesCapabilities) {
    this.host = new ManualHostUpdates(app.core, error => app.logError(error));
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    return this.tail.run('serial', () => {
      if (this.closed) throw new Error('更新服务正在关闭');
      return fn();
    });
  }

  async config(): Promise<UpdateConfig> {
    const stored = await this.app.core.readRecord<Pick<UpdateConfig, 'repositories' | 'autoUpdate'>>('records', CONFIG);
    return validateConfig({
      ...this.bundledDefaults,
      repositories: { ...this.bundledDefaults.repositories, ...stored?.value.repositories },
      ...(stored?.value.autoUpdate !== undefined ? { autoUpdate: stored.value.autoUpdate } : {}),
    });
  }

  async configure(config: { repositories?: UpdateConfig['repositories']; autoUpdate?: boolean }) {
    return this.tail.run('available', () => this.serial(async () => {
      if (this.closed) throw new Error('更新服务正在关闭');
      const [saved, remote] = await Promise.all([
        this.app.core.readRecord<Pick<UpdateConfig, 'repositories' | 'autoUpdate'>>('records', CONFIG),
        this.app.core.readRecord<RemoteUpdateCache>('records', REMOTE),
      ]);
      const previousRepositories = validateConfig({
        ...this.bundledDefaults,
        repositories: saved?.value.repositories ?? {},
      }).repositories;
      const nextRepositories = config.repositories ?? saved?.value.repositories ?? {};
      const nextAutoUpdate = config.autoUpdate !== undefined ? config.autoUpdate : saved?.value.autoUpdate;
      const validated = validateConfig({
        ...this.bundledDefaults,
        repositories: nextRepositories,
        ...(nextAutoUpdate !== undefined ? { autoUpdate: nextAutoUpdate } : {}),
      });
      const repositoriesChanged = JSON.stringify(previousRepositories) !== JSON.stringify(validated.repositories);
      await this.app.core.commitRecords([
        { table: 'records', key: CONFIG, expectedRevision: saved?.revision ?? null, value: { repositories: validated.repositories, ...(validated.autoUpdate !== undefined ? { autoUpdate: validated.autoUpdate } : {}) } },
        ...(repositoriesChanged ? [{ table: 'records' as const, key: REMOTE, expectedRevision: remote?.revision ?? null, value: emptyRemote() }] : []),
      ]);
      if (repositoriesChanged) {
        this.configGeneration++;
        this.checkErrors.clear();
      }
      this.app.touchUpdateCheckDependency?.();
      return this.view();
    }));
  }

  private async cachedNoteMeta(note: NoteRecord): Promise<{ origin?: InstalledNoteSource; activeHash?: string }> {
    const key = JSON.stringify([note.id, note.codeVersion ?? '', note.activeDirectory ?? '', note.installedSource ?? null, note.activeSourceHash ?? '', note.officialTemplate ?? null]);
    let pending = this.noteMetaCache.get(key);
    if (!pending) {
      if (this.noteMetaCache.size > 512) this.noteMetaCache.clear();
      pending = (async () => {
        const origin = await resolveInstalledNoteSource(note);
        if (!origin) return {};
        const activeHash = typeof note.activeSourceHash === 'string' && /^[a-f0-9]{64}$/.test(note.activeSourceHash)
          ? note.activeSourceHash
          : typeof note.activeDirectory === 'string'
            ? await directoryNoteSourceHash(note.activeDirectory, origin.kind)
            : undefined;
        return { origin, activeHash };
      })();
      this.noteMetaCache.set(key, pending);
    }
    return pending;
  }

  private async remoteCache(): Promise<RemoteUpdateCache> {
    const stored = (await this.app.core.readRecord<RemoteUpdateCache>('records', REMOTE))?.value;
    if (!stored || typeof stored !== 'object') return emptyRemote();
    const facts: Record<string, RemoteUpdateFact> = {};
    for (const [id, fact] of Object.entries(stored.facts ?? {})) {
      if (!fact || ('error' in fact && Boolean((fact as { error?: unknown }).error))) continue;
      facts[id] = fact;
    }
    return structuredClone({ facts, ...(stored.checkedAt !== undefined ? { checkedAt: stored.checkedAt } : {}) });
  }

  private async readRound(): Promise<UpdateRound | undefined> {
    const record = await this.app.core.readRecord<Pick<UpdateState, 'round'>>('records', STATE);
    return record?.value.round ? structuredClone(record.value.round) : undefined;
  }

  /** Derive current update items live from active notes and cached remote facts. */
  private async state(): Promise<UpdateState> {
    this.app.readUpdateCheckDependency?.();
    const [round, remote, config] = await Promise.all([
      this.readRound(),
      this.remoteCache(),
      this.config(),
    ]);
    const baseItems = await this.inventory(config);
    const items = baseItems.map(item => deriveUpdateItem(item, config, remote, this.checkErrors.get(item.id)));
    return structuredClone({
      ...(round ? { round } : {}),
      config,
      items,
      checking: this.isChecking,
      ...(remote.checkedAt !== undefined ? { checkedAt: remote.checkedAt } : {}),
    });
  }

  async view(): Promise<UpdateView> {
    const durable = await this.state();
    const notes = typeof this.app.core.listNotes === 'function' ? (await this.app.core.listNotes()).map(({ value }) => value) : [];
    const withIcon = await updatePresentation(notes);
    let interactions: import('../harness').Interaction[] | undefined;
    let sessionStatus: UpdateState['sessionStatus'];
    let round = durable.round ? { ...durable.round, items: durable.round.items.map(withIcon) } : undefined;
    if (round) {
      this.app.readNativeDependency();
      const sessionId = round.sessionId;
      const activeSession = !!sessionId && !round.paused && round.execution?.status === 'active';
      interactions = activeSession && typeof this.app.native?.interactions === 'function'
        ? this.app.native.interactions().filter(item => item.sessionId === sessionId)
        : [];
      const questions = interactions.filter(item => item.kind === 'question');
      const awaitingPermission = !round.paused && round.items.some(item => !terminal(item) && !!item.pendingPermissions);
      sessionStatus = interactions.some(item => item.kind === 'approval') || awaitingPermission
        ? 'approval'
        : questions.length
          ? 'needs-input'
          : sessionId && typeof this.app.native?.isRunning === 'function' && this.app.native.isRunning(sessionId)
            ? 'running'
            : 'idle';
      if (!round.paused) {
        round = {
          ...round,
          items: round.items.map(item => {
            if (item.pendingPermissions && !terminal(item)) return { ...item, status: 'needs-input' as const };
            const merging = round!.execution?.status === 'active' && round!.execution?.itemIds?.includes(item.id);
            if (merging && questions.length && !terminal(item)) return { ...item, status: 'needs-input' as const };
            if (item.status === 'needs-input' && !questions.some(q => q.questions?.some(entry => entry.id === item.id))) {
              return { ...item, status: 'updating' as const };
            }
            return item;
          }),
        };
      }
    }
    return {
      ...durable,
      items: durable.items.map(item => withIcon(item)),
      ...(round ? { round } : {}),
      ...(interactions ? { interactions } : {}),
      ...(sessionStatus ? { sessionStatus } : {}),
    };
  }

  private async save(state: Pick<UpdateState, 'round'>) {
    this.activeExecutionRequestId = state.round && !state.round.paused && state.round.execution?.status === 'active'
      ? state.round.execution.requestId
      : undefined;
    const stored = JSON.parse(JSON.stringify({ round: state.round }));
    await this.app.core.writeRecord('records', STATE, stored);
    if (state.round) await recordFinishedRound(this.app.core, state.round).catch(error => this.app.logError(message(error)));
  }

  async initialize(packageRoot: string) {
    this.packageRoot = packageRoot;
    const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
    if (manifest.workaUpdates) this.bundledDefaults = validateConfig(manifest.workaUpdates);
    this.version = manifest.version;
    await this.host.initialize(packageRoot, await this.config());
  }

  async start(packageRoot: string, options: { resumeOnly?: boolean } = {}) {
    if (options.resumeOnly && process.env.WORKA_DIAGNOSTICS_ONLY !== '1') throw new Error('仅诊断模式允许只恢复更新');
    await this.initialize(packageRoot);
    const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
    await mkdir(resolve(this.app.dataRoot, 'updates'), { recursive: true });
    if (!options.resumeOnly) this.stopPluginUpdates = await this.app.restorePluginUpdates(this.app.dataRoot, { root: this.packageRoot, version: this.version });
    await writeFileAtomic(resolve(this.app.dataRoot, 'updates/runtime.json'), JSON.stringify({ pid: process.pid }));
    await this.app.core.deleteRecord?.('records', LEGACY_AVAILABLE).catch(() => false);
    const config = await this.config();
    const record = await this.app.core.readRecord<Pick<UpdateState, 'round'>>('records', STATE);
    const round = record?.value.round ? structuredClone(record.value.round) : undefined;
    const previousHost = await this.app.core.readRecord<HostReceipt>('records', HOST_RECEIPT);
    await this.app.core.writeRecord('records', HOST_RECEIPT, {
      packageName: manifest.name, version: this.version, registry: config.registry, directory: packageRoot,
      ...(previousHost?.value.version === this.version && previousHost.value.checkSessionId ? { checkSessionId: previousHost.value.checkSessionId } : {}),
      pendingNotes: previousHost?.value.pendingNotes === true || !!previousHost && previousHost.value.version !== this.version,
      pendingCheck: previousHost?.value.pendingCheck === true || !!previousHost && previousHost.value.version !== this.version,
    });
    if (round) {
      const merging = round.execution?.status === 'active' ? new Set(round.execution.itemIds) : new Set<string>();
      for (const item of round.items) {
        if (item.pendingPermissions && !terminal(item)) {
          item.status = round.paused ? 'paused' : 'needs-input';
          continue;
        }
        if (merging.has(item.id) && item.status === 'needs-input') {
          item.status = 'updating';
          continue;
        }
        if (['queued', 'updating', 'needs-input', 'paused'].includes(item.status) && !merging.has(item.id)) {
          if (await this.noteCompleted(item)) {
            item.status = 'completed';
            item.stage = '已更新';
            item.requiresAdaptation = false;
            delete item.detail;
            delete item.error;
          } else {
            item.status = round.paused ? 'paused' : 'queued';
            item.detail = round.paused ? '已由你暂停' : '正在恢复未完成的验证';
          }
        }
      }
      round.phase = round.items.every(terminal) ? 'finished' : round.paused ? 'interrupted' : 'active';
      await this.save({ round });
    }
    this.activeExecutionRequestId = round && !round.paused && round.execution?.status === 'active'
      ? round.execution.requestId
      : undefined;
    await retainUpdateArtifacts({ dataRoot: this.app.dataRoot, core: this.app.core, currentRoundId: round?.id }).catch(error => this.app.logError(message(error)));
    const report = (error: unknown) => { if (!this.closed) this.app.logError(message(error)); };
    this.stopEvents = this.app.core.subscribe?.('executions', (event: SubscriptionEvent) => {
      if (!this.activeExecutionRequestId || event.key !== this.activeExecutionRequestId) return;
      void this.reconcileExecution(event.key).catch(report);
    });
    this.stopTurns = this.app.native?.onTurnEnd?.(sessionId => {
      if (!this.activeExecutionRequestId) return;
      void this.readRound().then(current => {
        if (current?.sessionId !== sessionId) return;
        if (current.execution?.status === 'active') return this.reconcileExecution(current.execution.requestId);
        return this.kick();
      }).catch(report);
    });
    const tick = () => {
      if (this.paused) return;
      void this.remoteCache().then(cache => {
        if (this.paused || this.closed) return;
        if (!cache.checkedAt || Date.now() - cache.checkedAt >= INTERVAL) return this.check({ autoApply: true });
      }).catch(report);
    };
    if (!options.resumeOnly) {
      this.startedPolling = true;
      this.host.start();
      void this.check().catch(report);
      if (!this.paused) {
        this.timer = setInterval(tick, INTERVAL);
        this.timer.unref?.();
      }
    }
    if (this.activeExecutionRequestId) void this.reconcileExecution(this.activeExecutionRequestId).catch(report);
    void this.kick();
  }

  private armPollingTimer() {
    if (this.closed || this.paused || !this.startedPolling || this.timer) return;
    const report = (error: unknown) => { if (!this.closed) this.app.logError(message(error)); };
    const tick = () => {
      if (this.paused) return;
      void this.remoteCache().then(cache => {
        if (this.paused || this.closed) return;
        if (!cache.checkedAt || Date.now() - cache.checkedAt >= INTERVAL) return this.check({ autoApply: true });
      }).catch(report);
    };
    this.timer = setInterval(tick, INTERVAL);
    this.timer.unref?.();
  }

  private async reconcileExecution(requestId: string) {
    if (this.closed) return;
    if (this.paused) {
      this.dirtyReconcileRequestId = requestId;
      return;
    }
    await this.serial(async () => {
      const round = await this.readRound();
      if (!round?.execution || round.execution.requestId !== requestId || round.execution.status !== 'active') return;
      const meta = await this.app.core.getExecutionMeta?.(requestId) ?? await this.app.core.getExecution?.(requestId);
      let status = meta?.value.status;
      let errorText = (meta?.value as { error?: string } | undefined)?.error;
      if ((!status || status === 'running' || status === 'accepted') && round.sessionId && typeof this.app.native?.requestResult === 'function') {
        const nativeResult = await this.app.native.requestResult(round.sessionId, requestId).catch(() => undefined);
        if (nativeResult?.reason && !nativeResult.running) {
          status = nativeResult.reason === 'cancelled' || nativeResult.reason === 'canceled'
            ? 'cancelled'
            : nativeResult.reason === 'completed'
              ? 'completed'
              : 'failed';
          errorText ??= nativeResult.error ?? nativeResult.failure?.message;
        }
      }
      if (!status || status === 'running' || status === 'accepted') return;
      round.execution.status = 'settled';
      if (status === 'cancelled') {
        round.paused = true;
        round.phase = 'interrupted';
        for (const item of round.items) if (!terminal(item)) { item.status = 'paused'; item.detail = '已由你暂停'; }
        await this.save({ round });
        return;
      }
      for (const itemId of round.execution.itemIds) {
        const entry = round.items.find(row => row.id === itemId);
        if (!entry || terminal(entry) || entry.pendingPermissions) continue;
        if (await this.noteCompleted(entry)) {
          entry.status = 'completed';
          entry.stage = '已更新';
          entry.requiresAdaptation = false;
          delete entry.error;
          delete entry.detail;
        } else {
          entry.status = 'failed';
          entry.requiresAdaptation = false;
          entry.error = errorText ?? '自动合并未完成验证，已保留当前可用版本';
          entry.detail = '自动合并未完成，保留旧版与隔离候选；可重试更新。';
        }
      }
      round.phase = round.items.every(terminal) ? 'finished' : 'active';
      await this.save({ round });
    });
    if (!this.closed) void this.kick();
  }

  private async admitAutoUpdates(view: UpdateView) {
    if (process.env.WORKA_DIAGNOSTICS_ONLY === '1' || process.env.WORKA_REPLAY === '1') return;
    if (view.config.autoUpdate === false) return;
    if (view.round && view.round.phase !== 'finished') return;
    const eligible = view.items.filter(item =>
      (item.kind === 'note' || item.kind === 'mascot')
      && !item.official
      && !item.customized
      && !item.source?.pinned
      && ['available', 'diverged'].includes(item.status)
      && !!item.target
      && !(view.round?.items ?? []).some(prev => prev.id === item.id && sameUpdateTarget(prev, item)),
    );
    if (!eligible.length) return;
    const firstNoteId = eligible.find(item => item.kind === 'note')?.id;
    const desktopId = view.round?.desktopId ?? (firstNoteId ? (await this.app.core.getNote(firstNoteId))?.value.desktopId : undefined);
    await this.enqueue(eligible.map(item => item.id), desktopId);
  }

  private async admitBundledNotes(view: UpdateView) {
    const receipt = await this.app.core.readRecord<HostReceipt>('records', HOST_RECEIPT);
    if (!receipt?.value.pendingNotes || receipt.value.version !== this.version) return;
    if (view.items.some(item => item.status === 'failed' && (item.official || item.inventoryFailure === 'official'))) return;
    const ids = view.items.filter(item => item.official && !item.customized && item.status === 'available').map(item => item.id);
    if (ids.length) {
      if (view.round && view.round.phase !== 'finished') return;
      const desktopId = view.round?.desktopId ?? (await this.app.core.getNote(ids[0]!))?.value.desktopId;
      const next = await this.enqueue(ids, desktopId);
      if (!ids.every(id => next.round?.items.some(item => item.id === id && item.target === view.items.find(row => row.id === id)?.target))) return;
    }
    await this.app.core.writeRecord('records', HOST_RECEIPT, { ...receipt.value, pendingNotes: false });
  }

  private async checkDesktopAfterUpgrade() {
    if (process.env.WORKA_DIAGNOSTICS_ONLY === '1') return;
    return this.tail.run('upgrade-check', async () => {
      if (this.closed) return;
      const receipt = await this.app.core.readRecord<HostReceipt>('records', HOST_RECEIPT);
      if (!receipt?.value.pendingCheck || receipt.value.version !== this.version || this.closed) return;
      const requestId = `update-check:${this.version}`;
      if (await this.app.core.getExecutionReceipt(requestId)) {
        await this.app.core.writeRecord('records', HOST_RECEIPT, { ...receipt.value, pendingCheck: false });
        return;
      }
      const round = (await this.app.core.readRecord<Pick<UpdateState, 'round'>>('records', STATE))?.value.round;
      if (round && round.phase !== 'finished') return;
      const engine = this.app.requireEngine(), broken: Array<{ id: string; name: string; desktopId?: string; problem: string }> = [];
      await engine.recoverOutdatedPublications?.();
      if (this.closed) return;
      for (const { value: note } of await this.app.core.listNotes()) {
        if (note.archived || !note.codeVersion) continue;
        const failure = await engine.publishedFailure?.(note.id).catch(error => {
          this.app.logError(`无法核实便笺 ${note.id} 的正式版本：${message(error)}`);
          return undefined;
        });
        if (!failure || failure.version !== note.codeVersion) continue;
        broken.push({ id: note.id, name: note.name ?? note.id, ...(note.desktopId ? { desktopId: note.desktopId } : {}), problem: failure.message.slice(0, 1000) });
      }
      if (!broken.length) {
        await this.app.core.writeRecord('records', HOST_RECEIPT, { ...receipt.value, pendingCheck: false });
        return;
      }
      const groups = new Map<string, typeof broken>();
      for (const item of broken) {
        const key = item.desktopId ?? '';
        const list = groups.get(key) ?? [];
        list.push(item);
        groups.set(key, list);
      }
      let checkSessionId = receipt.value.checkSessionId;
      let index = 0;
      const guide = this.app.updateGuidance?.() || resolve(this.packageRoot, 'skills/workbench/update.md');
      for (const [desktopKey, notes] of groups) {
        const primary = index++ === 0;
        const desktopId = desktopKey || undefined;
        if (primary && !checkSessionId) {
          checkSessionId = (await this.app.prepare({ ...(desktopId ? { desktopId } : {}), cwd: this.app.workspaceRoot }, { kind: 'user' })).sessionId;
          await this.app.core.writeRecord('records', HOST_RECEIPT, { ...receipt.value, checkSessionId });
        }
        await offerCompatibilityUpgrade(
          {
            workspaceRoot: this.app.workspaceRoot,
            core: this.app.core,
            prepare: (input, caller) => this.app.prepare(input, caller),
            runAgent: this.app.runAgent,
          },
          {
            ...(desktopId ? { desktopId } : {}),
            requestId: primary ? requestId : `${requestId}:${desktopKey}`,
            trigger: 'upgrade',
            version: this.version,
            notes,
            ...(primary && checkSessionId ? { existingSessionId: checkSessionId } : {}),
            contextFiles: [guide],
          },
        );
      }
      await this.app.core.writeRecord('records', HOST_RECEIPT, { ...receipt.value, ...(checkSessionId ? { checkSessionId } : {}), pendingCheck: false });
    });
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.pendingUpgradeCheck) {
      clearTimeout(this.pendingUpgradeCheck);
      this.pendingUpgradeCheck = undefined;
    }
    this.stopEvents?.();
    this.stopTurns?.();
    this.checkAbort?.abort();
    this.driveAbort?.abort();
    await this.host.close();
    for (const stage of this.pluginReloads.values()) stage.abort.abort();
    await Promise.allSettled([
      this.stopPluginUpdates?.(),
      this.tail.drain(),
      this.checking,
      this.executing,
      this.driving,
      ...[...this.pluginReloads.values()].map(stage => stage.job),
    ]);
  }

  private async inventory(config: UpdateConfig, notes?: readonly RecordSnapshot<NoteRecord>[]): Promise<UpdateItem[]> {
    if (typeof this.app.core.listNotes !== 'function') return [];
    const desktops = typeof this.app.core.listRecords === 'function'
      ? await this.app.core.listRecords<import('../core/types').DesktopRecord>('desktops') : [];
    const archivedDesktops = new Set(desktops.filter(row => row.value.archived).map(row => row.key));
    const items: UpdateItem[] = [];
    for (const { value: note } of notes ?? await this.app.core.listNotes()) {
      if (note.archived || note.desktopId && archivedDesktops.has(note.desktopId)) continue;
      let source: InstalledNoteSource | undefined;
      let activeHash: string | undefined;
      if (typeof note.activeDirectory === 'string' || note.installedSource !== undefined) {
        try {
          const meta = await this.cachedNoteMeta(note);
          source = meta.origin;
          activeHash = meta.activeHash;
        } catch {
          items.push({ id: note.id, kind: 'note', name: note.name ?? note.id, status: 'unknown', error: '无法核验已激活版本的来源，请手动确认' });
          continue;
        }
      }
      if (source?.kind === 'official-note') {
        try {
          const target = await bundledOfficial(this.packageRoot, this.app.dataRoot, source.template);
          items.push({
            id: note.id, name: note.name, kind: 'note', icon: note.icon ?? undefined,
            current: source.commit, target: target.hash, activeVersion: note.codeVersion, status: 'checking',
            installedSourceHash: source.sourceHash ?? source.commit,
            ...(activeHash ? { activeSourceHash: activeHash } : {}),
            official: { key: source.template, directory: target.directory, ...(source.commit ? { baseDirectory: officialCache(this.app.dataRoot, source.commit) } : {}) },
          });
        } catch (error) {
          items.push({ id: note.id, name: note.name, kind: 'note', status: 'failed', inventoryFailure: 'official', error: message(error) });
        }
        continue;
      }
      if (source) {
        items.push({
          id: note.id, kind: 'note', name: note.name ?? note.id, icon: note.icon ?? undefined,
          publication: source.kind === 'note-publication', current: source.commit, activeVersion: note.codeVersion, status: 'checking',
          ...(source.sourceHash ? { installedSourceHash: source.sourceHash } : {}),
          ...(activeHash ? { activeSourceHash: activeHash } : {}),
          ...(source.capabilities ? { capabilities: [...source.capabilities] } : {}),
          source: config.repositories[note.id] || { repository: source.repository, ref: source.ref, pinned: source.pinned, ...(source.trackTags ? { trackTags: true } : {}) },
          template: source.template,
        });
        continue;
      }
      items.push({
        id: note.id, kind: 'note', name: note.name ?? note.id, icon: note.icon ?? undefined, activeVersion: note.codeVersion,
        status: 'no-source', error: '缺少已核验的安装来源，请手动确认',
      });
    }
    for (const pack of await listMascotPacks(this.app.dataRoot).catch(() => [])) {
      if (!pack.origin) continue;
      const mascotId = `mascot:${pack.manifest.id}`;
      items.push({
        id: mascotId,
        kind: 'mascot',
        name: pack.manifest.name,
        icon: { type: 'emoji', value: '🙂' },
        publication: true,
        current: pack.origin.commit,
        activeVersion: pack.manifest.version,
        status: 'checking',
        source: config.repositories[mascotId] || {
          repository: pack.origin.repository,
          ref: pack.origin.ref,
          pinned: pack.origin.pinned,
          ...(pack.origin.trackTags ? { trackTags: true } : {}),
        },
        template: pack.origin.path,
      });
    }
    const providers = (await this.app.providerDependencies?.list() ?? []).filter(item => item.provider);
    const entries = typeof this.app.pluginEntries === 'function' ? this.app.pluginEntries() : [];
    if (this.packageRoot) {
      items.push(...(await installedPlugins(entries, this.packageRoot, this.app.dataRoot))
        .filter(item => !providers.some(provider => provider.packageName === item.plugin?.packageName)));
    }
    for (const installed of providers) {
      const provider = installed.provider!, origin = provider.source ? parseProviderSource(provider.source) : undefined;
      items.push({
        id: `plugin:${installed.packageName}:backend`, kind: 'plugin', name: installed.packageName,
        status: 'current', current: origin?.commit ?? provider.version, activeVersion: provider.version,
        capabilities: installed.capabilities, ...(origin ? { source: { repository: origin.repository, ref: origin.commit, pinned: true }, template: origin.path } : {}),
        provider: { version: provider.version, integrity: installed.integrity, source: provider.source, consumers: [...installed.owners] },
        plugin: { packageName: installed.packageName, directory: installed.directory, entryIds: [installed.entryId], registry: false, hostManaged: false, managedProvider: true },
      });
    }
    return items;
  }

  private async updateCheckedNote(snapshot: RecordSnapshot<NoteRecord>, patch: Partial<NoteRecord>): Promise<boolean> {
    try {
      await this.app.core.updateNote(snapshot.key, patch, { expectedRevision: snapshot.revision });
      return true;
    } catch (error) {
      if (error instanceof RevisionConflictError) return false;
      throw error;
    }
  }

  check(options?: { autoApply?: boolean }): Promise<UpdateView> {
    if (this.closed) return Promise.reject(new Error('更新服务正在关闭'));
    if (this.paused) {
      this.dirtyCheck = true;
      if (options?.autoApply) this.dirtyCheckAutoApply = true;
      return this.checking ?? this.view();
    }
    if (this.checking) {
      if (!options?.autoApply) return this.checking;
      return this.checking.then(async view => {
        await this.admitAutoUpdates(view);
        return this.view();
      });
    }
    const abort = this.checkAbort = new AbortController();
    let published = false;
    this.checking = (async () => {
      const { items, notesById, config, generation, previousFacts } = await this.tail.run('available', async () => {
        abort.signal.throwIfAborted();
        this.noteMetaCache.clear();
        const config = await this.config();
        const notes = await this.app.core.listNotes?.() ?? [];
        const items = await this.inventory(config, notes);
        const previous = await this.remoteCache();
        this.checkErrors.clear();
        this.isChecking = true;
        this.app.touchUpdateCheckDependency?.();
        const notesById = new Map(notes.map(note => [note.key, note]));
        return { items, notesById, config, generation: this.configGeneration, previousFacts: previous.facts };
      });
      const facts: Record<string, RemoteUpdateFact> = { ...previousFacts };
      const nextErrors = new Map<string, UpdateCheckError>();
      const refs = new Map<string, Promise<{ commit: string; ref?: string; installedCommit?: string }>>();
      const checkItem = async (original: UpdateItem) => {
        const item = structuredClone(original);
        const sourceKey = itemSourceKey(item);
        const previous = previousFacts[item.id];
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]);
        const now = Date.now();
        try {
          await abortableLookup(async () => {
            if (desktopManagedPackage(item.plugin?.packageName ?? '') || item.plugin?.managedProvider) return;
            if (item.kind === 'plugin') {
              if (!item.source || !item.plugin?.originCommit || item.source.pinned) return;
              const key = JSON.stringify(item.source);
              if (!refs.has(key)) refs.set(key, this.repositoryTarget(item.source, publicationConfig(item, config), signal));
              const target = (await refs.get(key)!).commit;
              if (!/^[a-f0-9]{40,64}$/i.test(target)) throw new Error('后台来源未提供固定提交');
              const relation = previous?.sourceKey === sourceKey && previous.checkedCommit === item.plugin.originCommit && previous.target === target && previous.versionRelation
                ? previous.versionRelation
                : await this.repositoryVersion(item.source, item.plugin.originCommit, target, publicationConfig(item, config), signal);
              facts[item.id] = { sourceKey, checkedCommit: item.plugin.originCommit, target, versionRelation: relation, checkedAt: Date.now() };
              return;
            }
            if (['no-source', 'unknown', 'failed'].includes(item.status)) return;
            if (item.kind === 'mascot') {
              if (!item.source) return;
              const pubConfig = publicationConfig(item, config);
              let target = item.source.pinned && /^[a-f0-9]{40,64}$/i.test(item.source.ref ?? '') ? item.source.ref : undefined;
              if (target && target === item.current) {
                allowedRepository(item.source.repository, pubConfig);
                facts[item.id] = { sourceKey, checkedCommit: item.current, target, versionRelation: 'same', checkedCodeVersion: item.activeVersion, checkedAt: Date.now() };
                return;
              }
              let resolvedRef: string | undefined;
              let removedTag: string | undefined;
              let versionRelation: import('./git-version').GitVersionRelation | undefined;
              if (!target && item.source.pinned) {
                target = await this.repositoryHead(item.source, pubConfig, signal);
              } else if (!target) {
                const key = JSON.stringify(item.source);
                if (!refs.has(key)) refs.set(key, this.repositoryTarget(item.source, pubConfig, signal));
                const head = await refs.get(key)!;
                target = head.commit;
                if (item.source.trackTags && head.ref && item.source.ref && highestReleaseTag([head.ref], true)) {
                  const wasTagged = Boolean(highestReleaseTag([item.source.ref], true));
                  if (wasTagged && !head.installedCommit) removedTag = item.source.ref;
                  else if (wasTagged && item.current !== head.installedCommit) throw new Error('已安装的上游版本标签指向了不同的提交');
                  const newer = !wasTagged || newerVersion(head.ref.slice(1), item.source.ref.slice(1));
                  resolvedRef = head.ref;
                  const reusable = previous && previous.sourceKey === sourceKey && previous.checkedCommit === item.current && previous.target === target && previous.ref === resolvedRef ? previous : undefined;
                  versionRelation = newer ? (reusable?.versionRelation ?? await this.repositoryVersion({ ...item.source, ref: head.ref }, item.current ?? '', head.commit, pubConfig, signal, item.template, true)) : 'same';
                }
              }
              const reusable = previous && previous.sourceKey === sourceKey && previous.checkedCommit === item.current && previous.target === target && previous.ref === resolvedRef ? previous : undefined;
              if (versionRelation === undefined) {
                versionRelation = reusable?.versionRelation ?? await this.repositoryVersion(item.source, item.current ?? '', target!, pubConfig, signal, item.template);
              }
              facts[item.id] = {
                sourceKey,
                checkedCommit: item.current,
                target,
                ...(resolvedRef ? { ref: resolvedRef } : {}),
                ...(removedTag ? { removedTag } : {}),
                versionRelation,
                checkedCodeVersion: item.activeVersion,
                checkedAt: Date.now(),
              };
              return;
            }
            const noteSnapshot = notesById.get(item.id);
            const note = noteSnapshot?.value;
            if (item.official) {
              const baseHash = item.installedSourceHash ?? item.current;
              const draftHash = typeof note?.codePath === 'string' ? await directoryNoteSourceHash(note.codePath, 'official-note') : undefined;
              const activeHash = item.activeSourceHash ?? (typeof note?.activeDirectory === 'string' ? await directoryNoteSourceHash(note.activeDirectory, 'official-note') : undefined);
              if (noteSnapshot && activeHash && item.target && activeHash === item.target && (!draftHash || draftHash === item.target) && item.current !== item.target) {
                const aligned = await this.updateCheckedNote(noteSnapshot, {
                  installedSource: updateNoteSource(item, item.target),
                  activeSourceHash: activeHash,
                  officialTemplate: { key: item.official.key, hash: item.target },
                });
                facts[item.id] = {
                  sourceKey, checkedCommit: aligned ? item.target : item.current, baseSourceHash: aligned ? item.target : baseHash,
                  target: item.target, targetSourceHash: item.target, draftCustomized: false, checkedCodeVersion: item.activeVersion, checkedAt: Date.now(),
                };
                return;
              }
              const draftCustomized = Boolean(baseHash && draftHash && draftHash !== baseHash);
              facts[item.id] = { sourceKey, checkedCommit: item.current, baseSourceHash: baseHash, target: item.target, targetSourceHash: item.target, draftCustomized, checkedCodeVersion: item.activeVersion, checkedAt: Date.now() };
              return;
            }
            if (!item.source) return;
            const pubConfig = publicationConfig(item, config);
            let target = pinnedNoteTarget(item, config);
            if (target && target === item.current) {
              allowedRepository(item.source.repository, pubConfig);
              facts[item.id] = { sourceKey, checkedCommit: item.current, target, versionRelation: 'same', checkedCodeVersion: item.activeVersion, checkedAt: Date.now() };
              return;
            }
            let resolvedRef: string | undefined;
            let removedTag: string | undefined;
            let versionRelation: import('./git-version').GitVersionRelation | undefined;
            if (!target && item.source.pinned) {
              target = await this.repositoryHead(item.source, pubConfig, signal);
            } else if (!target) {
              const key = JSON.stringify(item.source);
              if (!refs.has(key)) refs.set(key, this.repositoryTarget(item.source, pubConfig, signal));
              const head = await refs.get(key)!;
              target = head.commit;
              if (item.source.trackTags && head.ref && item.source.ref && highestReleaseTag([head.ref], true)) {
                const wasTagged = Boolean(highestReleaseTag([item.source.ref], true));
                if (wasTagged && !head.installedCommit) removedTag = item.source.ref;
                else if (wasTagged && item.current !== head.installedCommit) throw new Error('已安装的上游版本标签指向了不同的提交');
                const newer = !wasTagged || newerVersion(head.ref.slice(1), item.source.ref.slice(1));
                resolvedRef = head.ref;
                const reusable = previous && previous.sourceKey === sourceKey && previous.checkedCommit === item.current && previous.target === target && previous.ref === resolvedRef ? previous : undefined;
                versionRelation = newer ? (reusable?.versionRelation ?? await this.repositoryVersion({ ...item.source, ref: head.ref }, item.current ?? '', head.commit, pubConfig, signal, item.template, true)) : 'same';
              }
            }
            const reusable = previous && previous.sourceKey === sourceKey && previous.checkedCommit === item.current && previous.target === target && previous.ref === resolvedRef ? previous : undefined;
            if (versionRelation === undefined) {
              versionRelation = reusable?.versionRelation ?? await this.repositoryVersion(item.source, item.current ?? '', target!, pubConfig, signal, item.publication ? item.template : undefined);
            }
            const activeHash = item.activeSourceHash ?? (typeof note?.activeDirectory === 'string' ? await directoryNoteSourceHash(note.activeDirectory, 'note-publication') : undefined);
            const draftHash = typeof note?.codePath === 'string' ? await directoryNoteSourceHash(note.codePath, 'note-publication') : undefined;
            let baseSourceHash = item.installedSourceHash ?? (previous?.sourceKey === sourceKey && previous.checkedCommit === item.current ? previous.baseSourceHash : undefined);
            let targetSourceHash = previous?.sourceKey === sourceKey && previous.target === target ? previous.targetSourceHash : undefined;
            if ((activeHash || draftHash) && item.current && target) {
              const needed = [...(baseSourceHash ? [] : [item.current]), ...(target !== item.current && versionRelation !== 'same' && !targetSourceHash ? [target] : [])];
              if (needed.length) {
                const environment = await this.app.repositoryEnvironment?.(item.source.repository);
                const hashes = await readRemoteNoteSourceHashes(resolve(this.app.dataRoot, 'updates'), config,
                  resolvedRef ? { ...item.source, ref: resolvedRef } : item.source, item.template, needed, environment, this.app.downloadSource, signal).catch(() => undefined);
                if (hashes) {
                  baseSourceHash ??= hashes[item.current];
                  targetSourceHash = hashes[target] ?? (target === item.current || versionRelation === 'same' ? baseSourceHash : undefined);
                }
              } else if (target === item.current || versionRelation === 'same') {
                targetSourceHash = baseSourceHash;
              }
            }
            let checkedCommit = item.current;
            let draftCustomized = Boolean(baseSourceHash && draftHash && draftHash !== baseSourceHash);
            if (noteSnapshot && activeHash && targetSourceHash && activeHash === targetSourceHash && (!draftHash || draftHash === targetSourceHash) && item.current !== target) {
              const alignedItem: UpdateItem = { ...item, target, ...(resolvedRef ? { source: { ...item.source, ref: resolvedRef } } : {}) };
              const aligned = await this.updateCheckedNote(noteSnapshot, {
                installedSource: updateNoteSource(alignedItem, targetSourceHash),
                activeSourceHash: activeHash,
              });
              draftCustomized = false;
              if (aligned) {
                checkedCommit = target;
                baseSourceHash = targetSourceHash;
                versionRelation = 'same';
              }
            } else if (noteSnapshot && baseSourceHash && !noteSnapshot.value.installedSource?.sourceHash) {
              const currentOrigin = await resolveInstalledNoteSource(noteSnapshot.value).catch(() => undefined);
              if (currentOrigin && currentOrigin.commit === item.current) {
                await this.updateCheckedNote(noteSnapshot, {
                  installedSource: { ...currentOrigin, sourceHash: baseSourceHash },
                  ...(activeHash ? { activeSourceHash: activeHash } : {}),
                });
              }
            }
            facts[item.id] = {
              sourceKey,
              checkedCommit,
              ...(baseSourceHash ? { baseSourceHash } : {}),
              target,
              ...(targetSourceHash ? { targetSourceHash } : {}),
              ...(resolvedRef ? { ref: resolvedRef } : {}),
              ...(removedTag ? { removedTag } : {}),
              versionRelation,
              draftCustomized,
              checkedCodeVersion: item.activeVersion,
              checkedAt: Date.now(),
            };
          }, signal);
        } catch (error) {
          nextErrors.set(item.id, {
            sourceKey,
            error: signal.aborted && !abort.signal.aborted ? '检查更新超时（60 秒），请稍后重试' : message(error),
            checkedAt: now,
          });
        }
      };
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
        while (next < items.length) { const index = next++; await checkItem(items[index]!); }
      }));
      return this.tail.run('available', async () => {
        if (!abort.signal.aborted && generation === this.configGeneration) {
          this.checkErrors = nextErrors;
          this.isChecking = false;
          await this.app.core.writeRecord('records', REMOTE, { facts, checkedAt: Date.now() });
          this.app.touchUpdateCheckDependency?.();
          published = true;
        } else if (this.checkAbort === abort) {
          this.isChecking = false;
          this.app.touchUpdateCheckDependency?.();
        }
        abort.signal.throwIfAborted();
        return this.view();
      });
    })().then(async view => {
      if (published) {
        if (this.paused) {
          this.dirtyCheck = true;
          if (options?.autoApply) this.dirtyCheckAutoApply = true;
        } else {
          await this.admitBundledNotes(view);
          if (options?.autoApply) await this.admitAutoUpdates(await this.view());
          await this.checkDesktopAfterUpgrade().catch(error => this.app.logError(message(error)));
        }
      }
      return this.view();
    }).finally(() => {
      this.checking = undefined;
      if (this.checkAbort === abort) {
        this.checkAbort = undefined;
        if (this.isChecking) {
          this.isChecking = false;
          this.app.touchUpdateCheckDependency?.();
        }
      }
    });
    return this.checking;
  }

  async decidePermissions(itemId: string, hash: string, approve: boolean, roundId?: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效权限确认标识');
    const resume = await this.serial(async () => {
      const round = await this.readRound();
      if (!round || (roundId && round.id !== roundId)) throw new Error('找不到对应的更新轮次');
      const entry = round.items.find(item => item.id === itemId);
      if (!entry) throw new Error('项目不在本次更新轮次中');
      if (!entry.pendingPermissions) {
        if (!approve && entry.declinedPermissionHash === hash) return false;
        if (approve && !entry.declinedPermissionHash && entry.approvedPermissionHash === hash) return false;
      }
      // A declined request can still be explicitly approved.
      const expected = entry.pendingPermissions?.hash ?? entry.declinedPermissionHash;
      if (expected !== hash) throw new Error('待确认的新增权限已变化，请重新查看');
      delete entry.pendingPermissions;
      if (approve) {
        entry.approvedPermissionHash = hash;
        delete entry.declinedPermissionHash;
        delete entry.error;
        entry.status = 'queued';
        entry.stage = '等待更新';
        entry.detail = '已批准新增权限，正在继续更新';
        resumeRound(round);
      } else {
        entry.declinedPermissionHash = hash;
        entry.requiresAdaptation = false;
        entry.status = 'failed';
        entry.error = '已拒绝新增权限，保留当前可用版本';
        entry.detail = '已拒绝新增权限，旧版继续可用。';
        round.phase = round.items.every(terminal) ? 'finished' : 'active';
      }
      await this.save({ round });
      return approve;
    });
    if (resume) void this.kick();
    return this.view();
  }

  async enqueue(ids: string[], desktopId?: string) {
    await this.serial(async () => {
      const state = await this.state();
      const candidates = state.items;
      let round = state.round;
      const retryExisting = round?.phase === 'finished' && round.items.some(item =>
        ids.includes(item.id) && ['failed', 'interrupted'].includes(item.status)
        && sameUpdateTarget(item, candidates.find(candidate => candidate.id === item.id)));
      if (!round || round.phase === 'finished' && !retryExisting) {
        const duplicate = round && ids.every(id => {
          const related = round!.items.filter(item => item.id === id);
          return related.length > 0 && related.every(item => item.status === 'completed' && sameUpdateTarget(item, candidates.find(row => row.id === id)));
        });
        if (duplicate) return;
        round = { id: randomUUID(), schemaVersion: 2, phase: 'active', createdAt: Date.now(), config: await this.config(), items: [], ...(desktopId ? { desktopId } : {}) };
        state.round = round;
      }
      let changed = false;
      const sourceConfigOf = (cfg: UpdateConfig) => JSON.stringify({ ...cfg, autoUpdate: undefined });
      for (const id of new Set(ids)) {
        const related = round.items.filter(item => item.id === id);
        const candidate = candidates.find(item => item.id === id);
        if (candidate?.kind === 'plugin') throw new Error('后台更新需要在原生对话中独立构建并手动重载');
        if (desktopManagedPackage(candidate?.plugin?.packageName ?? '')) throw new Error('内置组件随 Worka App 更新');
        if (!related.length) {
          if (!candidate || !['available', 'diverged'].includes(candidate.status) || !candidate.target) continue;
          if (sourceConfigOf(state.config) !== sourceConfigOf(round.config)) throw new Error('源配置已改变；请先结束当前任务');
          round.items.push(queuedEntry(candidate));
          changed = true;
        } else for (const item of related) if (['failed', 'interrupted', 'paused'].includes(item.status)) {
          changed = true;
          if (item.status === 'paused') continue;
          if (item.status === 'failed') {
            delete item.declinedPermissionHash;
            delete item.candidate;
            delete item.diagnostics;
            delete item.detail;
          }
          item.status = 'queued';
          delete item.error;
          delete item.adaptationAttempted;
        }
      }
      if (!changed && !round.paused) return;
      resumeRound(round);
      await this.save(state);
    });
    void this.kick();
    return this.view();
  }

  private kick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.paused) {
      this.dirtyKick = true;
      return this.driving ?? Promise.resolve();
    }
    this.driveAgain = true;
    if (this.driving) return this.driving;
    this.driving = (async () => {
      do { this.driveAgain = false; await this.drive(); } while (this.driveAgain && !this.closed && !this.paused);
      if (this.driveAgain && this.paused) {
        this.driveAgain = false;
        this.dirtyKick = true;
      }
    })().catch(async error => {
      if (this.closed) return;
      this.app.logError(message(error));
      await this.serial(async () => {
        const round = await this.readRound();
        if (!round || round.paused || round.phase === 'finished') return;
        const item = round.items.find(row => row.status === 'updating') ?? round.items.find(row => row.status === 'queued');
        if (item) {
          item.status = item.candidate ? 'interrupted' : 'failed';
          item.error = message(error);
          item.detail = '更新未完成，保留恢复点。可重试更新。';
        }
        round.phase = round.items.every(terminal) ? 'finished' : 'active';
        this.driveAgain = round.items.some(row => row.status === 'queued');
        await this.save({ round });
      }).catch(cause => this.app.logError(message(cause)));
    }).finally(() => {
      this.driving = undefined;
      if (this.driveAgain && !this.closed) {
        if (this.paused) {
          this.driveAgain = false;
          this.dirtyKick = true;
        } else {
          void this.kick();
        }
      }
    });
    return this.driving;
  }

  private async drive() {
    const round = await this.readRound();
    if (this.closed || !round || round.paused || round.phase === 'finished') return;
    const beforeIds = new Set(round.items.map(item => item.id));
    this.driveAbort = new AbortController();
    try { await this.execute(round.id, this.driveAbort.signal); }
    finally { this.driveAbort = undefined; }
    let adaptItem: UpdateEntry | undefined;
    await this.serial(async () => {
      const task = await this.readRound();
      if (!task || task.id !== round.id || task.paused || this.closed) return;
      if (task.items.some(item => item.status === 'queued' && !item.requiresAdaptation && !beforeIds.has(item.id))) {
        this.driveAgain = true;
        await this.save({ round: task });
        return;
      }
      const candidate = task.items.find(item => !terminal(item) && item.requiresAdaptation && !item.pendingPermissions);
      if (candidate) {
        if (task.execution?.status === 'active' && task.execution.itemIds.includes(candidate.id)) return;
        if (process.env.WORKA_DIAGNOSTICS_ONLY === '1') {
          candidate.status = 'failed';
          candidate.requiresAdaptation = false;
          candidate.error = '诊断模式不启动自动合并，保留旧版与隔离候选';
          candidate.detail = '更新未完成，旧版仍可用。可重试更新。';
          if (task.items.some(item => item.status === 'queued' || (!terminal(item) && item.requiresAdaptation && !item.pendingPermissions))) {
            this.driveAgain = true;
            await this.save({ round: task });
            return;
          }
        } else {
          adaptItem = structuredClone(candidate);
          return;
        }
      }
      task.phase = task.items.every(terminal)
        ? 'finished'
        : task.items.some(entry => !terminal(entry) && !!entry.pendingPermissions)
          ? 'active'
          : 'interrupted';
      await this.save({ round: task });
      if (task.phase === 'finished') {
        if (this.paused) {
          this.dirtyUpgradeCheck = true;
        } else if (!this.pendingUpgradeCheck) {
          this.pendingUpgradeCheck = setTimeout(() => {
            this.pendingUpgradeCheck = undefined;
            if (this.closed) return;
            if (this.paused) { this.dirtyUpgradeCheck = true; return; }
            void this.checkDesktopAfterUpgrade().catch(error => { if (!this.closed) this.app.logError(message(error)); });
          }, 0);
          this.pendingUpgradeCheck.unref?.();
        }
      }
    });
    if (adaptItem && !this.closed) {
      await this.launchAdaptation(round.id, adaptItem.id);
    }
  }

  private guidePath() {
    return this.app.updateGuidance?.() || resolve(this.packageRoot, 'skills/workbench/update.md');
  }

  private adaptationPrompt(round: UpdateRound, item: UpdateEntry) {
    const directory = resolve(item.preparedPath!, 'candidate');
    const guide = this.guidePath();
    const failure = item.diagnostics ? `\n上次失败：${item.diagnostics.slice(0, 4000)}` : '';
    return `把「${item.name}」更新到 ${item.target}，保留本地定制并证明可用（任务 ${round.id}，itemId ${JSON.stringify(item.id)}）。\n候选目录：${directory}\n三方比较（base/local/incoming）在 ${resolve(item.preparedPath!, 'comparison.json')}，自动合并结果与冲突在 ${resolve(item.preparedPath!, 'merge.json')}；私密文件正文不在其中，候选目录里的本地副本保持原样。做法见 ${guide}。${failure}\n使用 updates.candidate.read({"itemId":${JSON.stringify(item.id)},"path":"冲突文件路径"}) 读取候选和三方文本，再用 updates.candidate.write({"itemId":${JSON.stringify(item.id)},"path":"冲突文件路径","sha256":"读取返回的摘要","content":"完整合并文本"}) 修改候选，通过 updates.validate 验证后调用 updates.activate 发布。需要用户决定互斥偏好时只用原生提问工具问一次。`;
  }

  private async launchAdaptation(roundId: string, itemId: string) {
    let sessionId: string | undefined;
    let desktopId: string | undefined;
    let requestId: string | undefined;
    let prompt = '';
    await this.serial(async () => {
      const round = await this.readRound();
      if (!round || round.id !== roundId || round.paused || round.phase === 'finished') return;
      const item = round.items.find(row => row.id === itemId);
      if (!item || terminal(item) || !item.requiresAdaptation || !item.preparedPath) return;
      desktopId = round.desktopId;
      const prepared = await this.app.prepare({ ...(round.desktopId ? { desktopId: round.desktopId } : {}), cwd: this.app.workspaceRoot, title: `合并更新 · ${item.name}` }, { kind: 'user' });
      sessionId = prepared.sessionId;
      round.sessionId = sessionId;
      await this.app.core.writeRecord('records', `updates:session:${sessionId}`, { roundId: round.id, itemId: item.id });
      const generation = (round.execution?.generation ?? 0) + 1;
      requestId = `update-merge:${round.id}:${item.id}:${generation}`;
      prompt = this.adaptationPrompt(round, item);
      item.status = 'updating';
      item.stage = '适配';
      item.adaptationAttempted = true;
      round.execution = {
        requestId,
        generation,
        status: 'active',
        prompt,
        createdAt: Date.now(),
        itemIds: [item.id],
        expiresAt: Date.now() + 2 * 60 * 60_000,
      };
      round.phase = 'active';
      await this.save({ round });
    });
    if (!sessionId || !requestId) return;
    try {
      const result = await this.app.runAgent(
        { goal: prompt, contextFiles: [this.guidePath()], grant: null, wakeReason: 'update-merge' },
        { sessionId, requestId, ...(desktopId ? { desktopId } : {}) },
        this.schedulerCaller,
      );
      await this.serial(async () => {
        const round = await this.readRound();
        if (!round || round.id !== roundId) return;
        if (result?.runId) round.runId = result.runId;
        await this.save({ round });
      });
    } catch (error) {
      let hasMoreWork = false;
      await this.serial(async () => {
        const round = await this.readRound();
        if (!round || round.id !== roundId) return;
        if (requestId && round.execution?.requestId === requestId) round.execution.status = 'settled';
        const entry = round.items.find(row => row.id === itemId);
        if (entry && !terminal(entry)) {
          entry.status = 'failed';
          entry.requiresAdaptation = false;
          entry.diagnostics = message(error);
          entry.error = message(error);
          entry.detail = '模型暂不可用，已保留旧版与候选副本；恢复后可重试更新。';
        }
        hasMoreWork = !round.paused && round.items.some(row => row.status === 'queued' || (!terminal(row) && row.requiresAdaptation && !row.pendingPermissions));
        round.phase = round.items.every(terminal) ? 'finished' : 'active';
        await this.save({ round });
      });
      if (hasMoreWork && !this.closed) this.driveAgain = true;
    }
  }

  private execute(roundId: string, signal?: AbortSignal): Promise<UpdateState> {
    this.executing ??= this.executeQueue(roundId, signal).finally(() => { this.executing = undefined; });
    return this.executing;
  }

  private async executionStage(roundId: string, itemId: string, stage: string) {
    return this.serial(async () => {
      const round = await this.ownedRound(roundId);
      const item = round.items.find(row => row.id === itemId)!;
      item.stage = stage;
      await this.save({ round });
    });
  }

  private async executeQueue(roundId: string, signal?: AbortSignal) {
    const seen = new Set<string>();
    while (!this.closed) {
      const round = await this.ownedRound(roundId);
      if (round.items.some(row => row.status === 'updating')) return this.state();
      const item = round.items.find(row => row.status === 'queued' && !seen.has(row.id));
      if (!item) return this.state();
      seen.add(item.id);
      let activating = false;
      try {
        signal?.throwIfAborted();
        if (item.kind === 'mascot') {
          if (await this.noteCompleted(item)) { await this.complete(roundId, item.id); continue; }
          await this.beginItem(roundId, item.id);
          await this.updateMascotItem(roundId, item.id, signal);
          await this.complete(roundId, item.id);
          continue;
        }
        if (item.kind !== 'note') throw new Error('更新队列仅处理便笺或形象');
        if (await this.noteCompleted(item)) { await this.complete(roundId, item.id); continue; }
        await this.beginItem(roundId, item.id);
        if (item.requiresAdaptation && item.preparedPath) return this.state();
        if (item.candidate || (item.preparedPath && item.approvedPermissionHash && item.adaptationAttempted)) { activating = true; await this.activate(roundId, item.id, signal); continue; }
        const preparation = await this.prepareItem(roundId, item.id, signal);
        if (preparation.conflicts.length > 0) return this.state();
        activating = true;
        await this.activate(roundId, item.id, signal);
      } catch (error) {
        if (signal?.aborted) {
          return this.serial(async () => {
            const interrupted = await this.readRound();
            if (!interrupted || interrupted.id !== roundId || interrupted.paused) return this.state();
            const active = interrupted.items.find(row => row.id === item.id)!;
            if (active.status !== 'completed') {
              active.status = interrupted.paused ? 'paused' : 'queued';
              active.detail = interrupted.paused ? '已由你暂停' : '正在恢复未完成的验证';
            }
            interrupted.phase = 'interrupted';
            await this.save({ round: interrupted });
            return this.state();
          });
        }
        await this.serial(async () => {
          const currentRound = await this.ownedRound(roundId);
          const entry = currentRound.items.find(row => row.id === item.id)!;
          if (await this.noteCompleted(entry)) {
            entry.status = 'completed';
            entry.stage = '已更新';
            entry.requiresAdaptation = false;
            delete entry.error;
            delete entry.detail;
          } else if (error instanceof UpdatePermissionRequiredError) {
            this.applyPendingPermissions(currentRound, entry, error);
          } else {
            const uncertainSwitch = Boolean(entry.candidate && (await this.app.core.getNote(entry.id))?.value?.codeVersion !== entry.activeVersion);
            const semanticConflict = activating && !!entry.preparedPath && !entry.adaptationAttempted
              && (entry.customized || error instanceof ConnectionCompatibilityError)
              && !uncertainSwitch
              && !(error instanceof ProviderDependencyError)
              && !(error instanceof ProviderPlanChangedError);
            if (semanticConflict) {
              entry.requiresAdaptation = true;
              entry.stage = '适配';
              entry.diagnostics = message(error);
              delete entry.error;
              delete entry.candidate;
              entry.detail = '合并后候选验证未通过，正在由 Agent 适配本地定制';
            } else {
              entry.status = uncertainSwitch || error instanceof ProviderPlanChangedError ? 'interrupted' : 'failed';
              entry.requiresAdaptation = false;
              entry.diagnostics = message(error);
              entry.error = message(error);
              entry.detail = entry.status === 'interrupted'
                ? '候选未核验完成，保留恢复点；可重试更新。'
                : '更新未完成，旧版仍可用。可重试更新。';
            }
          }
          await this.save({ round: currentRound });
        });
      }
    }
    return this.state();
  }

  private async prepareItem(roundId: string, itemId: string, signal?: AbortSignal) {
    const round = await this.ownedRound(roundId);
    const fresh = round.items.find(row => row.id === itemId)!;
    await this.executionStage(roundId, fresh.id, '备份');
    const engine = this.app.requireEngine(), draft = await engine.get(fresh.id);
    const note = (await this.app.note(fresh.id)).value;
    const origin = await resolveInstalledNoteSource(note).catch(() => undefined);
    const kind = fresh.official ? 'official-note' : 'note-publication';
    const expectedBase = origin?.sourceHash ?? (fresh.official ? fresh.current : (await this.remoteCache()).facts[fresh.id]?.baseSourceHash);
    if (expectedBase && !fresh.customized) {
      const activeHash = typeof note.activeDirectory === 'string' ? await directoryNoteSourceHash(note.activeDirectory, kind) : undefined;
      const draftHash = typeof note.codePath === 'string' ? await directoryNoteSourceHash(note.codePath, kind) : undefined;
      if ((activeHash && activeHash !== expectedBase) || (draftHash && draftHash !== expectedBase)) {
        fresh.customized = true;
      }
    }
    const snapshot = resolve(fresh.recoveryPath!, 'snapshots', randomUUID());
    const sourceSnapshotPath = resolve(snapshot, 'source');
    await assertBackupSpace(this.app.dataRoot, [{ path: String(note.codePath), exclude: ['node_modules', '.sdk', '.git', '.build', 'output', '.browser-profile'] }]);
    const baseSourceHash = await snapshotSource(String(note.codePath), sourceSnapshotPath);
    if (draft.sourceVersion !== (await engine.get(fresh.id)).sourceVersion) throw new Error('准备期间草稿已变化');
    await this.serial(async () => {
      const currentRound = await this.ownedRound(roundId), entry = currentRound.items.find(i => i.id === itemId)!;
      entry.baseVersion = draft.sourceVersion;
      entry.baseSourceHash = baseSourceHash;
      if (fresh.customized) entry.customized = true;
      delete entry.candidate;
      await this.save({ round: currentRound });
    });
    fresh.baseVersion = draft.sourceVersion;
    fresh.baseSourceHash = baseSourceHash;
    await this.executionStage(roundId, fresh.id, '下载与三方比较');
    const { prepareUpdate } = await import('./prepare');
    const preparationItem = { ...fresh, recoveryPath: snapshot };
    const preparation = await prepareUpdate(
      resolve(this.app.dataRoot, 'updates'),
      round.config,
      preparationItem,
      sourceSnapshotPath,
      preparationItem.source ? await this.app.repositoryEnvironment?.(preparationItem.source.repository) : undefined,
      this.app.downloadSource,
      signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000),
    );
    await this.serial(async () => {
      const currentRound = await this.ownedRound(roundId), entry = currentRound.items.find(i => i.id === itemId)!;
      entry.preparedPath = preparation.directory;
      entry.targetSourceHash = preparation.targetSourceHash;
      delete entry.candidate;
      if (preparation.conflicts.length > 0) {
        entry.requiresAdaptation = true;
        entry.stage = '适配';
        entry.detail = `检测到同段冲突（${preparation.conflicts.join('、')}），正在由 Agent 处理候选副本`;
      } else {
        entry.requiresAdaptation = false;
      }
      await this.save({ round: currentRound });
    });
    await this.candidateConsent(roundId, fresh.id, preparation.candidateDirectory, signal);
    return preparation;
  }

  private async candidateConsent(roundId: string, itemId: string, directory: string, signal?: AbortSignal, caller: Caller = this.schedulerCaller): Promise<ProviderPlan[]> {
    const round = await this.ownedRound(roundId, itemId, caller);
    const entry = round.items.find(row => row.id === itemId);
    const providers = await readProviderRequirements(directory);
    if (providers && !this.app.providerDependencies) throw new ProviderDependencyError('当前 Worka 不支持安装这个便笺的 Provider 依赖，请更新后重试');
    const providerPlan = await this.app.providerDependencies?.plan(providers, signal) ?? [];
    if (entry?.kind === 'note' && !entry.official) {
      const noteRecord = (await this.app.core.getNote(itemId))?.value;
      const currentDir = typeof noteRecord?.activeDirectory === 'string' ? noteRecord.activeDirectory : typeof noteRecord?.codePath === 'string' ? noteRecord.codePath : undefined;
      if (currentDir) {
        const readDeclared = async (dir: string) => {
          const caps = await noteSourceCapabilities(dir).catch(() => []);
          const def = await readNotePublication(dir).catch(() => undefined);
          const prereqs = (def?.prerequisites ?? []).map(p => p.name);
          return new Set([...caps, ...prereqs]);
        };
        const currentCaps = await readDeclared(currentDir);
        const nextCaps = await readDeclared(directory);
        const addedCapabilities = [...nextCaps].filter(cap => !currentCaps.has(cap)).sort();
        const providerChanges = providerPlan.filter(plan => plan.action !== 'reuse');
        if (addedCapabilities.length > 0 || providerChanges.length > 0) {
          const hash = createHash('sha256').update(JSON.stringify({
            target: entry.target ?? null,
            capabilities: addedCapabilities,
            providers: providerPlanIdentity(providerChanges),
          })).digest('hex');
          if (entry.declinedPermissionHash === hash && entry.approvedPermissionHash !== hash) {
            throw new ProviderDependencyError('已拒绝新增权限，保留当前可用版本');
          }
          if (entry.approvedPermissionHash !== hash) {
            throw new UpdatePermissionRequiredError({ hash, capabilities: addedCapabilities, providers: providerChanges });
          }
        }
      }
    }
    return providerPlan;
  }

  private async ownedRound(roundId: string, itemId?: string, caller: Caller = this.schedulerCaller): Promise<UpdateRound> {
    const record = await this.app.core.readRecord<Pick<UpdateState, 'round'>>('records', STATE);
    const round = record?.value.round ? structuredClone(record.value.round) : undefined;
    if (!round || round.id !== roundId) throw new Error('仅本轮更新执行可以写入');
    if (caller !== this.schedulerCaller) {
      if (caller.kind !== 'agent' || caller.sessionId !== round.sessionId) throw new Error('仅本轮更新合并会话可以写入');
      const execution = round.execution;
      if (!execution || execution.status === 'settled' || round.paused) throw new Error('本次合并已结束');
      if (execution.expiresAt !== undefined && Date.now() >= execution.expiresAt) throw new Error('本次合并已超时');
      if (itemId && !execution.itemIds.includes(itemId)) throw new Error('项目不属于本次合并');
    }
    if (round.paused) throw new Error('更新已由用户暂停');
    if (itemId && !round.items.some(item => item.id === itemId)) throw new Error('项目不在更新队列中');
    return round;
  }

  private beginItem(roundId: string, itemId: string) {
    return this.serial(async () => {
      const round = await this.ownedRound(roundId);
      const item = round.items.find(row => row.id === itemId);
      if (!item) throw new Error('项目不在更新队列中');
      if (round.items.some(other => other.id !== item.id && other.status === 'updating')) throw new Error('更新必须串行执行');
      if (item.status === 'completed') throw new Error('项目已经处理');
      if (item.kind === 'note' && !item.recoveryPath) {
        const note = (await this.app.note(item.id)).value;
        const code = await this.app.requireEngine().get(item.id);
        if (code.status === 'building') throw new Error('等待当前草稿构建结束');
        const backup = resolve(this.app.dataRoot, 'updates', round.id, item.id);
        await assertBackupSpace(this.app.dataRoot, typeof note.codePath === 'string' ? [{ path: note.codePath }] : []);
        await mkdir(backup, { recursive: true });
        if (typeof note.codePath === 'string') await snapshotSource(note.codePath, resolve(backup, 'source'));
        await writeFile(resolve(backup, 'note.json'), JSON.stringify({ note, state: await this.app.core.readRecord('states', note.stateRef) }, null, 2));
        item.recoveryPath = backup;
        item.baseVersion = code.sourceVersion;
      }
      item.status = 'updating';
      delete item.detail;
      round.phase = 'active';
      await this.save({ round });
    });
  }

  private complete(roundId: string, itemId: string, caller: Caller = this.schedulerCaller) {
    return this.serial(async () => {
      const round = await this.ownedRound(roundId, itemId, caller), item = round.items.find(row => row.id === itemId)!;
      if (!await this.noteCompleted(item)) throw new Error('实际激活版本尚未通过核验');
      item.status = 'completed';
      item.stage = '已更新';
      item.requiresAdaptation = false;
      delete item.detail;
      delete item.error;
      this.noteMetaCache.clear();
      const notificationKey = `update:${round.id}:${item.id}`;
      if (await this.app.core.getNotification(notificationKey)) await this.app.core.clearNotification(notificationKey);
      await this.save({ round });
      return caller === this.schedulerCaller ? this.state() : this.view();
    });
  }

  private async updateMascotItem(roundId: string, itemId: string, signal?: AbortSignal) {
    const round = await this.ownedRound(roundId, itemId);
    const item = round.items.find(entry => entry.id === itemId);
    if (!item || item.kind !== 'mascot' || !item.source || !item.current || !item.target) throw new Error('缺少形象更新来源');
    const packId = itemId.startsWith('mascot:') ? itemId.slice(7) : itemId;
    const localPack = await readInstalledMascotPack(this.app.dataRoot, packId);
    if (!localPack) throw new Error('找不到已安装的形象包');
    const template = item.template ?? '.';
    const prefix = template === '.' ? '' : `${template}/`;
    const repository = allowedRepository(item.source.repository, publicationConfig(item, round.config));
    const env = await this.app.repositoryEnvironment?.(item.source.repository);
    const git = (args: string[]) => command('git', args, undefined, signal, env);
    const [baseFiles, incomingFiles] = await withRepositoryCache(
      resolve(this.app.dataRoot, 'updates'),
      repository,
      [item.current, item.target],
      git,
      async repo => {
        const readAt = async (rev: string) => ({
          'manifest.json': await command('git', ['-C', repo, 'show', `${rev}:${prefix}manifest.json`], undefined, signal, env) + '\n',
          'pack.js': await command('git', ['-C', repo, 'show', `${rev}:${prefix}pack.js`], undefined, signal, env) + '\n',
        });
        return Promise.all([readAt(item.current!), readAt(item.target!)]);
      },
    );
    const localFiles = {
      'manifest.json': JSON.stringify(localPack.manifest, null, 2) + '\n',
      'pack.js': localPack.source.endsWith('\n') ? localPack.source : localPack.source + '\n',
    };
    const merged = mergeUpdate(baseFiles, localFiles, incomingFiles);
    if (merged.conflicts.length) {
      throw new Error(`形象本地修改与新版冲突（${merged.conflicts.join('、')}），保留当前版本`);
    }
    const mergedMap = Object.fromEntries(merged.files.map((file: { path: string; content: string }) => [file.path, file.content]));
    const parsedManifest = parseMascotPackManifest(JSON.parse(mergedMap['manifest.json'] ?? '{}'));
    if (parsedManifest instanceof Error || parsedManifest.id !== packId) {
      throw new Error('新版形象清单校验失败，保留当前版本');
    }
    const incomingManifest = parseMascotPackManifest(JSON.parse(incomingFiles['manifest.json']));
    if (!(incomingManifest instanceof Error)) parsedManifest.version = incomingManifest.version;
    await installMascotPack(this.app.dataRoot, {
      manifest: parsedManifest,
      source: mergedMap['pack.js'] ?? localPack.source,
      origin: {
        repository: item.source.repository,
        commit: item.target,
        ref: item.source.ref ?? 'main',
        path: template,
        pinned: item.source.pinned ?? false,
        ...(item.source.trackTags ? { trackTags: true } : {}),
      },
    });
  }

  private async noteCompleted(item: UpdateEntry) {
    if (item.kind === 'mascot') {
      const packId = item.id.startsWith('mascot:') ? item.id.slice(7) : item.id;
      const origin = await readMascotPackSource(this.app.dataRoot, packId);
      if (!origin || !item.source || !item.target) return false;
      return origin.repository === item.source.repository
        && origin.commit === item.target.toLowerCase()
        && origin.path === (item.template ?? '.')
        && origin.ref === (item.source.ref ?? 'main')
        && origin.pinned === (item.source.pinned ?? false)
        && Boolean(origin.trackTags) === Boolean(item.source.trackTags);
    }
    if (item.kind !== 'note') return false;
    const note = await this.app.core.getNote(item.id);
    if (!note || typeof note.value.activeDirectory !== 'string' || note.value.codeVersion === item.activeVersion) return false;
    try {
      const source = await resolveInstalledNoteSource(note.value);
      if (!sameInstalledSourceIdentity(source, updateNoteSource(item))) return false;
      const code = await this.app.requireEngine().get(item.id);
      if (!(code.sourceReady ?? (code.status === 'ready'))) return false;
    } catch { return false; }
    return true;
  }

  async buildConfig(noteId: string): Promise<UpdateConfig | undefined> {
    const [record, config] = await Promise.all([
      this.app.core.readRecord<Pick<UpdateState, 'round'>>('records', STATE),
      this.config(),
    ]);
    return record?.value.round?.items.some(item => item.id === noteId && item.status === 'updating') ? record.value.round.config : config;
  }

  private applyPendingPermissions(round: UpdateRound, entry: UpdateEntry, error: UpdatePermissionRequiredError) {
    entry.pendingPermissions = error.permissions;
    entry.status = 'needs-input';
    entry.stage = '等待授权';
    entry.requiresAdaptation = false;
    delete entry.error;
    entry.detail = message(error);
    if (round.execution?.status === 'active' && round.execution.itemIds.includes(entry.id)) {
      round.execution.status = 'settled';
    }
    round.phase = round.items.every(terminal) ? 'finished' : 'active';
  }

  private async handleCandidateFailure(roundId: string, itemId: string, caller: Caller, error: unknown): Promise<never> {
    if (error instanceof UpdatePermissionRequiredError && caller !== this.schedulerCaller) {
      await this.serial(async () => {
        const currentRound = await this.ownedRound(roundId, itemId, caller);
        const entry = currentRound.items.find(i => i.id === itemId)!;
        if (entry.status !== 'updating') throw new Error('本次合并已结束');
        this.applyPendingPermissions(currentRound, entry, error);
        await this.save({ round: currentRound });
      });
      if (!this.closed) void this.kick();
      throw new Error(`${message(error)}；已转交用户在更新界面确认，本轮适配可结束`);
    }
    await this.serial(async () => {
      const currentRound = await this.readRound();
      const entry = currentRound?.id === roundId ? currentRound.items.find(i => i.id === itemId) : undefined;
      if (!entry || !currentRound) return;
      entry.diagnostics = message(error);
      await this.save({ round: currentRound });
    });
    throw error;
  }

  async activate(roundId: string | undefined, itemId: string, signal?: AbortSignal, caller: Caller = this.schedulerCaller) {
    roundId ??= (await this.app.core.readRecord<Pick<UpdateState, 'round'>>('records', STATE))?.value.round?.id ?? '';
    const round = await this.ownedRound(roundId, itemId, caller), item = round.items.find(row => row.id === itemId);
    if (!item || item.kind !== 'note' || item.status !== 'updating' || !item.preparedPath || !item.baseVersion) throw new Error('便笺尚未准备隔离候选');
    const engine = this.app.requireEngine();
    if (!engine.buildCandidate || !engine.commitCandidate) throw new Error('运行器缺少候选验证能力，保留旧版');
    if (item.candidate && (await this.app.note(itemId)).value.codeVersion === item.candidate.version) {
      return this.complete(roundId, itemId, caller);
    }
    const directory = resolve(item.preparedPath, 'candidate');
    await assertCandidateSource(directory, item);
    const actor = caller === this.schedulerCaller ? 'user:local' : caller.sessionId ?? `user:${caller.device ?? 'local'}`;
    try {
      const providerPlan = await this.candidateConsent(roundId, itemId, directory, signal, caller);
      const withPlan = <T>(operation: () => Promise<T>): Promise<T> => this.app.providerDependencies ? this.app.providerDependencies.withPlan(providerPlan, operation) : operation();
      await this.serial(async () => {
        const currentRound = await this.ownedRound(roundId!, itemId, caller);
        currentRound.items.find(i => i.id === itemId)!.stage = '验证';
        await this.save({ round: currentRound });
      });
      const candidate = await withPlan(() => engine.buildCandidate!(itemId, directory, signal, item.candidate, 'update', actor));
      await this.serial(async () => {
        const currentRound = await this.ownedRound(roundId!, itemId, caller);
        currentRound.items.find(i => i.id === itemId)!.candidate = candidate;
        await this.save({ round: currentRound });
      });
      const kind = item.official ? 'official-note' : 'note-publication';
      const candidateHash = await directoryNoteSourceHash(candidate.directory, kind);
      let baselineHash = item.targetSourceHash ?? (item.official ? item.target : candidateHash);
      // Rounds prepared by an older host may still have an adapted candidate but no recorded upstream hash.
      if (!item.targetSourceHash && !item.official && (item.customized || item.adaptationAttempted) && item.source && item.target) {
        const fact = (await this.remoteCache()).facts[itemId];
        if (fact?.target === item.target && fact.targetSourceHash) {
          baselineHash = fact.targetSourceHash;
        } else {
          const env = await this.app.repositoryEnvironment?.(item.source.repository);
          const remoteHashes = await readRemoteNoteSourceHashes(
            resolve(this.app.dataRoot, 'updates'), round.config, item.source, item.template, [item.target], env, this.app.downloadSource, signal,
          );
          baselineHash = remoteHashes[item.target];
        }
      }
      const nextOrigin = updateNoteSource(item, baselineHash);
      await this.app.withNoteMaintenance(itemId, async () => {
        await this.ownedRound(roundId!, itemId, caller);
        signal?.throwIfAborted();
        await assertCandidateSource(candidate.directory, item);
        const finalPlan = await this.candidateConsent(roundId!, itemId, candidate.directory, signal, caller);
        if (providerPlanIdentity(finalPlan) !== providerPlanIdentity(providerPlan)) throw new ProviderPlanChangedError();
        const commit = () => engine.commitCandidate!(
          itemId, candidate, directory, item.baseVersion!, signal, item.baseSourceHash,
          async () => { await this.ownedRound(roundId!, itemId, caller); await assertCandidateSource(candidate.directory, item); },
          undefined, actor, nextOrigin,
        );
        await (this.app.providerDependencies ? this.app.providerDependencies.withPlan(finalPlan, commit) : commit());
        const updatedNote = (await this.app.note(itemId)).value;
        await this.app.core.updateNote(itemId, {
          installedSource: nextOrigin,
          ...(candidateHash ? { activeSourceHash: candidateHash } : {}),
          ...(item.official ? {
            officialTemplate: { key: item.official.key, hash: item.target! },
            templateSource: null,
            publicationMode: 'local',
            publicationDefinition: await readNotePublication(String(updatedNote.activeDirectory)) as unknown as import('../core/types').JsonValue,
          } : {}),
        });
      });
      return this.complete(roundId, itemId, caller);
    } catch (error) {
      return this.handleCandidateFailure(roundId!, itemId, caller, error);
    }
  }

  async validate(roundId: string | undefined, itemId: string, caller: Caller, signal?: AbortSignal) {
    roundId ??= (await this.readRound())?.id ?? '';
    const round = await this.ownedRound(roundId, itemId, caller), item = round.items.find(row => row.id === itemId);
    if (!item || item.kind !== 'note' || item.status !== 'updating' || !item.preparedPath) throw new Error('便笺尚未准备隔离候选');
    const engine = this.app.requireEngine();
    if (!engine.buildCandidate || !engine.checkCandidate) throw new Error('运行器缺少候选验证能力');
    const directory = resolve(item.preparedPath, 'candidate');
    await assertCandidateSource(directory, item);
    try {
      const providerPlan = await this.candidateConsent(roundId, itemId, directory, signal, caller);
      const withPlan = <T>(operation: () => Promise<T>): Promise<T> => this.app.providerDependencies ? this.app.providerDependencies.withPlan(providerPlan, operation) : operation();
      const candidate = await withPlan(() => engine.buildCandidate!(itemId, directory, signal, item.candidate, 'update', caller.sessionId ?? `user:${caller.device ?? 'local'}`));
      await this.serial(async () => {
        const currentRound = await this.ownedRound(roundId!, itemId, caller);
        currentRound.items.find(i => i.id === itemId)!.candidate = candidate;
        await this.save({ round: currentRound });
      });
      await assertCandidateSource(candidate.directory, item);
      const finalPlan = await this.candidateConsent(roundId, itemId, candidate.directory, signal, caller);
      if (providerPlanIdentity(finalPlan) !== providerPlanIdentity(providerPlan)) throw new ProviderPlanChangedError();
      const check = () => engine.checkCandidate!(itemId, candidate, signal);
      const proof = await (this.app.providerDependencies ? this.app.providerDependencies.withPlan(finalPlan, check) : check());
      return { valid: true as const, ...proof, version: candidate.version };
    } catch (error) {
      return this.handleCandidateFailure(roundId!, itemId, caller, error);
    }
  }

  private candidatePath(root: string, name: string) {
    if (!name || name.includes('\\') || name.split('/').some(p => !p || ['..', '.', 'node_modules', '.git', '.sdk', '.build', 'output'].includes(p)) || name.startsWith('/')) {
      throw new Error('无效候选源码路径');
    }
    return resolve(root, name);
  }

  private async candidateTextPath(preparedPath: string, path: string) {
    if (!publicationFile(path) || path.startsWith('worka-prebuilt/') || isPrivateSourcePath(path)) throw new Error('候选文件不允许通过合并工具访问');
    const requestedRoot = resolve(preparedPath, 'candidate');
    if ((await lstat(requestedRoot)).isSymbolicLink()) throw new Error('候选目录不能是符号链接');
    const root = await realpath(requestedRoot);
    const target = this.candidatePath(root, path);
    let cursor = root;
    for (const part of path.split('/')) {
      cursor = resolve(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink()) throw new Error('候选文件不能包含符号链接');
    }
    const info = await lstat(target);
    if (!info.isFile() || info.size > 256 * 1024 || await realpath(target) !== target) throw new Error('候选文件必须是 256 KiB 以内的普通文本');
    return target;
  }

  private async candidateText(target: string) {
    const bytes = await readFile(target);
    if (bytes.length > 256 * 1024 || bytes.includes(0)) throw new Error('候选文件不是允许的文本');
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('候选文件不是 UTF-8 文本');
    return { content: text, sha256: createHash('sha256').update(bytes).digest('hex') };
  }

  async readCandidateFile(roundId: string | undefined, itemId: string, path: string, caller: Caller) {
    roundId ??= (await this.readRound())?.id ?? '';
    return this.serial(async () => {
      const round = await this.ownedRound(roundId!, itemId, caller);
      const item = round.items.find(row => row.id === itemId);
      if (!item?.preparedPath || item.status !== 'updating' || !item.requiresAdaptation) throw new Error('本轮没有可编辑的合并候选');
      const target = await this.candidateTextPath(item.preparedPath, path);
      const file = await this.candidateText(target);
      const comparison = JSON.parse(await readFile(resolve(item.preparedPath, 'comparison.json'), 'utf8'));
      const versions = Object.fromEntries(['base', 'local', 'incoming'].map(key => {
        const value = comparison[key]?.[path];
        if (value !== undefined && (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > 256 * 1024)) throw new Error('三方版本不是允许的文本');
        return [key, value ?? null];
      }));
      return { path, ...file, versions };
    });
  }

  async writeCandidateFile(roundId: string | undefined, itemId: string, path: string, sha256: string, content: string, caller: Caller) {
    if (!/^[a-f0-9]{64}$/.test(sha256) || content.includes('\0') || Buffer.byteLength(content) > 256 * 1024) throw new Error('无效候选文本或摘要');
    roundId ??= (await this.readRound())?.id ?? '';
    return this.serial(async () => {
      const round = await this.ownedRound(roundId!, itemId, caller);
      const item = round.items.find(row => row.id === itemId);
      if (!item?.preparedPath || item.status !== 'updating' || !item.requiresAdaptation) throw new Error('本轮没有可编辑的合并候选');
      const target = await this.candidateTextPath(item.preparedPath, path);
      if ((await this.candidateText(target)).sha256 !== sha256) throw new Error('候选文件已变化，请重新读取');
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, content, { flag: 'wx', mode: (await lstat(target)).mode & 0o777 });
        await this.ownedRound(roundId!, itemId, caller);
        if (await this.candidateTextPath(item.preparedPath, path) !== target || (await this.candidateText(target)).sha256 !== sha256) throw new Error('候选文件已变化，请重新读取');
        await rename(temporary, target);
      } finally { await rm(temporary, { force: true }); }
      delete item.candidate;
      await this.save({ round });
      return { path, sha256: createHash('sha256').update(content).digest('hex') };
    });
  }

  /** Local, already-built backend edits use the same immutable runtime and native cutover. */
  async reloadPlugin(input: { packageName: string; directory?: string; source?: string; origin?: PluginOrigin }, caller: Caller, signal?: AbortSignal) {
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    if (caller.kind !== 'user' && caller.kind !== 'agent') throw new Error('后台插件更新需要用户或当前对话');
    if (caller.dryRun || caller.replay) throw new Error('试跑或回放不能安装后台插件');
    if (desktopManagedPackage(input.packageName)) throw new Error('宿主核心组件须通过 Worka App 更新');
    if (Boolean(input.directory) === Boolean(input.source)) throw new Error('后台更新需要 directory 或固定 source，且只能选择一个');
    if (input.origin && !input.directory) throw new Error('后台安装来源只能随本地构建目录记录');
    const origin = input.origin ? pluginOrigin(input.origin) : undefined;
    const source = input.source ? parseProviderSource(input.source).source : undefined;
    const directory = input.directory ? resolve(input.directory) : undefined;
    signal?.throwIfAborted();
    if (source) {
      if (!this.app.providerDependencies) throw new Error('当前宿主不支持 Provider 依赖安装');
      return this.reloadProvider(input.packageName, source, combined => this.app.providerDependencies!.installSource(input.packageName, source, combined), signal);
    }
    const prebuilt = await access(resolve(directory!, 'worka-extension.json')).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
    const installed = (await this.app.providerDependencies?.list() ?? []).find(item => item.packageName === input.packageName);
    if (origin && (prebuilt || installed)) throw new Error('显式 Git 来源只用于本地构建后台，预构建 Provider 沿用其发布来源');
    if (installed && !installed.provider) {
      if (!prebuilt) throw new Error('桌面固定后台只能显式重载已发布的 worka-extension.json 制品');
      return this.reloadProvider(input.packageName, directory!, async combined => {
        const { stageDesktopExtension } = await import('../desktop-extension-publication');
        const runtime = await stageDesktopExtension(directory!, { dataRoot: this.app.dataRoot, hostAnchor: resolve(this.packageRoot, 'package.json') });
        if (runtime.packageName !== input.packageName) throw new Error('后台包身份与更新目标不一致');
        combined.throwIfAborted();
        await this.app.reloadPlugin({
          dataRoot: this.app.dataRoot, packageName: input.packageName, directory: runtime.directory,
          previousDirectory: installed.directory, entryIds: [installed.entryId], capabilities: runtime.capabilities,
          previousCapabilities: installed.capabilities,
          ownedInstallation: { entry: runtime.entry, integrity: runtime.integrity, hostAnchor: resolve(this.packageRoot, 'package.json') },
        }, combined);
        return { ...installed, directory: runtime.directory, entry: runtime.entry, capabilities: runtime.capabilities, integrity: runtime.integrity };
      }, signal);
    }
    if (prebuilt || installed) {
      if (!prebuilt) throw new Error('受管理 Provider 只能安装预构建 worka-extension.json 制品，请先发布后台');
      if (!this.app.providerDependencies) throw new Error('当前宿主不支持 Provider 依赖安装');
      return this.reloadProvider(input.packageName, directory!, combined => this.app.providerDependencies!.installDirectory(input.packageName, directory!, combined), signal);
    }
    return this.reloadPluginDirectory({ packageName: input.packageName, directory: directory!, ...(origin ? { origin } : {}) }, signal);
  }

  private reloadProvider(packageName: string, source: string, install: (signal: AbortSignal) => Promise<PluginInstallation>, signal?: AbortSignal) {
    if (this.closed) throw new Error('更新服务正在关闭');
    const running = this.pluginReloads.get(packageName);
    if (running) {
      if (running.source !== source) throw new Error('该后台插件正在更新另一版本');
      return running.job;
    }
    const abort = new AbortController(), combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const job = Promise.resolve().then(async () => {
      combined.throwIfAborted();
      const installed = await install(combined);
      return { completed: true as const, packageName, directory: installed.directory, capabilities: installed.capabilities, integrity: installed.integrity };
    }).finally(() => this.pluginReloads.delete(packageName));
    this.pluginReloads.set(packageName, { source, abort, job });
    return job;
  }

  private async reloadPluginDirectory(input: { packageName: string; directory: string; origin?: PluginOrigin }, signal?: AbortSignal) {
    if (this.closed) throw new Error('更新服务正在关闭');
    const source = resolve(input.directory), identity = JSON.stringify([source, input.origin]), running = this.pluginReloads.get(input.packageName);
    if (running) {
      if (running.source !== identity) throw new Error('该后台插件正在更新另一版本');
      return running.job;
    }
    const abort = new AbortController(), combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const job = (async () => {
      const directory = await realpath(source);
      combined.throwIfAborted();
      const found = (await installedPlugins(this.app.pluginEntries(), this.packageRoot, this.app.dataRoot))
        .find(item => item.plugin?.packageName === input.packageName);
      if (found?.plugin?.hostManaged || desktopManagedPackage(input.packageName)) throw new Error('宿主核心组件须通过 Worka App 更新');
      const previous = found?.plugin?.entryIds.length ? found.plugin : undefined;
      const old = previous ? JSON.parse(await readFile(resolve(previous.directory, 'worka.json'), 'utf8')) : {};
      const { stagePluginRuntime } = await import('./plugin-runtime');
      const runtime = await stagePluginRuntime({
        dataRoot: this.app.dataRoot, sourceDirectory: directory,
        previousDirectory: previous?.directory ?? directory, packageName: input.packageName,
        workaRoot: this.packageRoot,
      }, combined);
      const previousCapabilities: string[] = old.capabilities ?? [];
      if (runtime.capabilities.some(name => this.app.hasExtension(name) && !previousCapabilities.includes(name)))
        throw new Error('新版插件能力名称与另一后台冲突');
      if (input.origin) await recordImportedPluginSource(this.app.dataRoot, runtime.directory, input.packageName, input.origin);
      combined.throwIfAborted();
      if (previous) await this.app.reloadPlugin({
        dataRoot: this.app.dataRoot, packageName: input.packageName,
        directory: runtime.directory, previousDirectory: previous.directory, entryIds: previous.entryIds,
        capabilities: runtime.capabilities, previousCapabilities,
      }, combined);
      else await this.app.installBuiltPlugin({
        dataRoot: this.app.dataRoot, packageName: input.packageName,
        directory: runtime.directory, capabilities: runtime.capabilities,
      }, combined);
      return { completed: true as const, packageName: input.packageName, ...runtime };
    })().finally(() => this.pluginReloads.delete(input.packageName));
    this.pluginReloads.set(input.packageName, { source: identity, abort, job });
    return job;
  }

  private async assertPluginOperation(packageName: string, caller: Caller) {
    if (caller.kind !== 'user' && caller.kind !== 'agent') throw new Error('后台插件操作需要用户或当前对话');
    if (caller.dryRun || caller.replay) throw new Error('试跑或回放不能修改后台插件');
    if (this.pluginReloads.has(packageName)) throw new Error('该后台插件正在更新');
    if (desktopManagedPackage(packageName)) throw new Error('宿主核心组件须通过 Worka App 更新');
  }

  async rollbackPlugin(packageName: string, caller: Caller, signal?: AbortSignal) {
    await this.assertPluginOperation(packageName, caller);
    signal?.throwIfAborted();
    if (!this.app.rollbackPlugin) throw new Error('当前宿主不支持后台插件回退');
    const result = await this.app.rollbackPlugin(packageName);
    return { rolledBack: true as const, packageName, ...result };
  }

  async removePlugin(packageName: string, caller: Caller, signal?: AbortSignal) {
    await this.assertPluginOperation(packageName, caller);
    signal?.throwIfAborted();
    if (!this.app.removePlugin) throw new Error('当前宿主不支持卸载后台插件');
    await this.app.removePlugin(packageName);
    return { removed: true as const, packageName };
  }

  loadedVersion() { return this.version; }

  async environment() {
    const providers = (await this.app.providerDependencies?.list() ?? []).filter(item => item.provider);
    return {
      worka: { version: this.version, directory: this.packageRoot },
      providers: providers.map(item => ({
        name: item.packageName, capabilities: item.capabilities,
        loaded: item.capabilities.every(name => this.app.hasExtension(name)), delivery: 'note-dependency',
        version: item.provider!.version, source: item.provider!.source, integrity: item.integrity,
      })),
      dataRoot: this.app.dataRoot, workspaceRoot: this.app.workspaceRoot,
      node: { executable: process.execPath, version: process.versions.node },
      runtimeDirectory: process.env.WORKA_DESKTOP_RUNTIME,
    };
  }

  private async repositoryTarget(source: RepositorySource, config: UpdateConfig, signal: AbortSignal) {
    if (source.trackTags) return gitReleaseHead(source, config, signal, await this.app.repositoryEnvironment?.(source.repository));
    return { commit: await this.repositoryHead(source, config, signal) };
  }

  private async repositoryHead(source: { repository: string; ref?: string }, config: UpdateConfig, signal?: AbortSignal) {
    return gitHead(source.repository, source.ref, config, signal, await this.app.repositoryEnvironment?.(source.repository));
  }

  private async repositoryVersion(source: RepositorySource, current: string, target: string, config: UpdateConfig, signal?: AbortSignal, path?: string, newerTag = false) {
    return gitVersionRelation(resolve(this.app.dataRoot, 'updates'), source, current, target, config, await this.repositoryCommand(source.repository, signal), path, newerTag);
  }

  private async repositoryCommand(repository: string, signal?: AbortSignal): Promise<typeof command> {
    const environment = await this.app.repositoryEnvironment?.(repository);
    return (file, args, cwd) => command(file, args, cwd, signal, file === 'git' ? environment : undefined);
  }

  private desktopLocation() {
    if (process.env.WORKA_DESKTOP !== '1' || !process.env.DSH_HOME || !process.env.WORKA_DESKTOP_RUNTIME) throw new Error('此操作仅适用于桌面宿主');
    return { home: process.env.DSH_HOME, profile: 'web', cli: resolve(process.env.WORKA_DESKTOP_RUNTIME, 'node_modules/@deepseek-ai/dsh/lib/bin.js') };
  }

  async appAuthorization(sourceOverride?: { host: string; owner: string; repo: string }) {
    this.desktopLocation();
    const source = sourceOverride ?? JSON.parse(await readFile(resolve(process.env.WORKA_DESKTOP_RUNTIME!, 'app-updates.json'), 'utf8'));
    const origin = `https://${source.host}`;
    const environment = await (this.app.appUpdateEnvironment ?? this.app.repositoryEnvironment)?.(`${origin}/${source.owner}/${source.repo}`);
    if (environment?.GIT_CONFIG_KEY_0 !== `http.${origin}/.extraHeader`) return {};
    const header = environment.GIT_CONFIG_VALUE_0;
    if (!header?.startsWith('Authorization: Basic ')) return {};
    const value = Buffer.from(header.slice('Authorization: Basic '.length), 'base64').toString('utf8');
    return value.startsWith('x-access-token:') ? { token: value.slice('x-access-token:'.length) } : {};
  }

  async hasPendingWork() {
    const record = await this.app.core.readRecord<Pick<UpdateState, 'round'>>('records', STATE);
    const round = record?.value.round;
    return !!this.executing || !!this.driving || this.pluginReloads.size > 0 || !!this.app.isHostActive?.()
      || !!round && !round.paused && round.items.some(item => !terminal(item));
  }

  pause(): void;
  pause(roundId: string): Promise<UpdateView>;
  pause(roundId?: string): void | Promise<UpdateView> {
    if (roundId === undefined) {
      this.paused = true;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
      if (this.pendingUpgradeCheck) {
        clearTimeout(this.pendingUpgradeCheck);
        this.pendingUpgradeCheck = undefined;
        this.dirtyUpgradeCheck = true;
      }
      this.host.pause();
      return;
    }
    return this.pauseRound(roundId);
  }

  private async pauseRound(roundId: string) {
    await this.serial(async () => {
      const round = await this.readRound();
      if (!round || round.id !== roundId || round.phase === 'finished') return;
      round.paused = true;
      round.phase = 'interrupted';
      for (const item of round.items) if (!terminal(item)) { item.status = 'paused'; item.detail = '已由你暂停'; }
      await this.save({ round });
      this.driveAbort?.abort();
    });
    return this.view();
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    const busyInMemory = Boolean(
      this.checking
      || this.isChecking
      || this.host.checking
      || this.driving
      || this.executing
      || this.pluginReloads.size > 0
      || this.tail.has('serial')
      || this.tail.has('available')
      || this.tail.has('upgrade-check')
      || this.pendingUpgradeCheck
      || this.dirtyReconcileRequestId
      || this.app.isHostActive?.(),
    );
    if (busyInMemory) return { idle: false, nextWakeAt: null };
    const round = await this.readRound();
    const activeRound = Boolean(
      round
      && !round.paused
      && (
        round.execution?.status === 'active'
        || (round.phase === 'active' && round.items.some(item => !terminal(item) && !item.pendingPermissions))
      ),
    );
    const recheckedBusy = Boolean(
      this.checking
      || this.isChecking
      || this.host.checking
      || this.driving
      || this.executing
      || this.pluginReloads.size > 0
      || this.tail.has('serial')
      || this.tail.has('available')
      || this.tail.has('upgrade-check')
      || this.pendingUpgradeCheck
      || this.dirtyReconcileRequestId
      || this.app.isHostActive?.(),
    );
    return { idle: !activeRound && !recheckedBusy, nextWakeAt: null };
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.host.resume();
    if (this.closed) {
      this.dirtyReconcileRequestId = undefined;
      this.dirtyKick = false;
      this.dirtyUpgradeCheck = false;
      this.dirtyCheck = false;
      this.dirtyCheckAutoApply = false;
      return;
    }
    this.armPollingTimer();
    const report = (error: unknown) => { if (!this.closed) this.app.logError(message(error)); };
    const reconcileId = this.dirtyReconcileRequestId;
    const shouldKick = this.dirtyKick;
    const shouldUpgradeCheck = this.dirtyUpgradeCheck;
    const shouldCheck = this.dirtyCheck;
    const autoApply = this.dirtyCheckAutoApply;
    this.dirtyReconcileRequestId = undefined;
    this.dirtyKick = false;
    this.dirtyUpgradeCheck = false;
    this.dirtyCheck = false;
    this.dirtyCheckAutoApply = false;
    if (reconcileId) void this.reconcileExecution(reconcileId).catch(report);
    if (shouldKick) void this.kick();
    if (shouldUpgradeCheck) void this.checkDesktopAfterUpgrade().catch(report);
    if (shouldCheck) void this.check(autoApply ? { autoApply: true } : undefined).catch(report);
  }
}
