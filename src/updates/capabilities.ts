import { guidancePath } from '../release-guidance';
import type { CoreStore } from '../core/store';
import { dependencyKey } from '../core/query-dependencies';
import type { NoteRecord, RecordSnapshot, SubscriptionCallback } from '../core/types';
import type { HarnessAdapter } from '../harness';
import type { Caller, CodeEngine, SessionPrepareResult } from '../application/contracts';
import type { CommandRegistry } from '../resources/commands';
import type { PluginEntry } from './plugins';
import type { PluginReloadInput } from '../plugin-reload';
import type { ProviderDependencies } from '../provider-dependencies';

/** The update domain never receives the Workbench, store internals or native context. */
export interface UpdatesCapabilities {
  isHostActive?(): boolean;
  repositoryEnvironment?(repository: string): Promise<NodeJS.ProcessEnv | undefined>;
  appUpdateEnvironment?(repository: string): Promise<NodeJS.ProcessEnv | undefined>;
  /** Downloads one commit of a repository without git, so publication updates work on machines without git. */
  downloadSource?: import('./prepare').SourceDownload;
  readonly providerDependencies?: Pick<ProviderDependencies, 'installSource' | 'installDirectory' | 'list' | 'plan' | 'withPlan'>;
  readonly dataRoot: string;
  readonly workspaceRoot: string;
  readonly core: Pick<CoreStore,
    'readRecord' | 'writeRecord' | 'deleteRecord' | 'commitRecords' | 'listRecords' | 'scanRecords' | 'listNotes' | 'getNote' | 'updateNote' |
    'getExecution' | 'getExecutionReceipt' | 'getExecutionMeta' | 'queryExecutionMeta' | 'updateExecution' |
    'getNotification' | 'clearNotification' | 'updateSession'> & {
      subscribe?(table: 'executions', listener: SubscriptionCallback): () => void;
    };
  readonly native: Pick<HarnessAdapter,
    'interactions' | 'onTurnEnd' | 'requestResult' |
    'cancelUpdateTurn' | 'isRunning' | 'askQuestions'>;
  readNativeDependency(): void;
  readUpdateCheckDependency?(): void;
  touchUpdateCheckDependency?(): void;
  logError(message: string): void;
  hasExtension(name: string): boolean;
  pluginEntries(): readonly PluginEntry[];
  reloadPlugin(input: PluginReloadInput, signal?: AbortSignal): ReturnType<HarnessAdapter['reloadPlugin']>;
  installBuiltPlugin(input: import('../plugin-reload').PluginBuiltInstallInput, signal?: AbortSignal): ReturnType<HarnessAdapter['installBuiltPlugin']>;
  rollbackPlugin?(packageName: string): ReturnType<HarnessAdapter['rollbackPlugin']>;
  removePlugin?(packageName: string): ReturnType<HarnessAdapter['removePlugin']>;
  restorePluginUpdates(dataRoot: string, host?: {root:string;version:string}): ReturnType<HarnessAdapter['restorePluginUpdates']>;
  prepare(input: Record<string, unknown>, caller: Caller): Promise<SessionPrepareResult>;
  runAgent: import('../application/sessions').SessionApplication['run'];
  note(id: string): Promise<RecordSnapshot<NoteRecord>>;
  requireEngine(): Pick<CodeEngine, 'get' | 'publishedFailure' | 'recoverOutdatedPublications' | 'activate' | 'buildCandidate' | 'commitCandidate' | 'checkCandidate'>;
  /** Release-controlled update playbook. */
  updateGuidance?(): string;
  withNoteMaintenance: CommandRegistry['withNoteMaintenance'];
}

/** Composition adapter: all objects crossing into Updates are explicit allowlists. */
export function updatesCapabilities(input: {
  isHostActive?: UpdatesCapabilities['isHostActive'];
  repositoryEnvironment?: UpdatesCapabilities['repositoryEnvironment'];
  appUpdateEnvironment?: UpdatesCapabilities['appUpdateEnvironment'];
  downloadSource?: UpdatesCapabilities['downloadSource'];
  providerDependencies?: UpdatesCapabilities['providerDependencies'];
  core: CoreStore;
  native: HarnessAdapter;
  dataRoot: string;
  workspaceRoot: string;
  hasExtension: UpdatesCapabilities['hasExtension'];
  extensionOwner?: (name: string) => object | undefined;
  beginReloadExtensions?: (names: readonly string[]) => () => void;
  retireExtensions: (names: readonly string[]) => Promise<void>;
  prepare: UpdatesCapabilities['prepare'];
  runAgent: UpdatesCapabilities['runAgent'];
  note: UpdatesCapabilities['note'];
  requireEngine(): CodeEngine;
  withNoteMaintenance: UpdatesCapabilities['withNoteMaintenance'];
}): UpdatesCapabilities {
  const { core, native } = input;
  const records: UpdatesCapabilities['core'] = Object.freeze({
    readRecord: (...args) => core.readRecord(...args),
    writeRecord: (...args) => core.writeRecord(...args),
    deleteRecord: (...args) => core.deleteRecord(...args),
    commitRecords: (...args) => core.commitRecords(...args),
    listRecords: (...args) => core.listRecords(...args),
    scanRecords: (...args) => core.scanRecords(...args),
    listNotes: (...args) => core.listNotes(...args),
    getNote: (...args) => core.getNote(...args),
    updateNote: (...args) => core.updateNote(...args),
    getExecution: (...args) => core.getExecution(...args),
    getExecutionReceipt: (...args) => core.getExecutionReceipt(...args),
    getExecutionMeta: (...args) => core.getExecutionMeta(...args),
    queryExecutionMeta: (...args) => core.queryExecutionMeta(...args),
    updateExecution: (...args) => core.updateExecution(...args),
    getNotification: (...args) => core.getNotification(...args),
    clearNotification: (...args) => core.clearNotification(...args),
    updateSession: (...args) => core.updateSession(...args),
    subscribe: (table, listener) => core.subscribe(table, listener),
  } satisfies UpdatesCapabilities['core']);
  return Object.freeze({
    isHostActive: input.isHostActive ?? (() => native.hasRunningAgents()),
    repositoryEnvironment: input.repositoryEnvironment,
    appUpdateEnvironment: input.appUpdateEnvironment,
    downloadSource: input.downloadSource,
    ...(input.providerDependencies ? { providerDependencies: Object.freeze({
      list: () => input.providerDependencies!.list(),
      plan: (requirements, signal) => input.providerDependencies!.plan(requirements, signal),
      withPlan: (plan, operation) => input.providerDependencies!.withPlan(plan, operation),
      installSource: (packageName: string, source: string, signal?: AbortSignal) => input.providerDependencies!.installSource(packageName, source, signal),
      installDirectory: (packageName: string, directory: string, signal?: AbortSignal) => input.providerDependencies!.installDirectory(packageName, directory, signal),
    }) } : {}),
    dataRoot: input.dataRoot,
    workspaceRoot: input.workspaceRoot,
    core: records,
    native: Object.freeze({
      interactions: () => native.interactions(),
      onTurnEnd: listener => native.onTurnEnd(listener),
      requestResult: (sessionId, requestId) => native.requestResult(sessionId, requestId),
      cancelUpdateTurn: sessionId => native.cancelUpdateTurn(sessionId),
      isRunning: sessionId => native.isRunning(sessionId),
      askQuestions: (sessionId, questions, signal) => native.askQuestions(sessionId, questions, signal),
    } satisfies UpdatesCapabilities['native']),
    readNativeDependency: () => { core.dependencies.read(dependencyKey('source', 'native')); },
    readUpdateCheckDependency: () => { core.dependencies.read(dependencyKey('source', 'updates-check')); },
    touchUpdateCheckDependency: () => { core.dependencies.source('updates-check'); },
    logError: (message: string) => { native.logger.error(message); },
    hasExtension: (name: string) => input.hasExtension(name),
    pluginEntries: () => native.pluginEntries(),
    reloadPlugin: (params, signal) => native.reloadPlugin(params, {
      has: name => input.hasExtension(name),
      owner: name => input.extensionOwner?.(name),
      beginReload: names => input.beginReloadExtensions ? input.beginReloadExtensions(names) : () => {},
      retire: names => input.retireExtensions(names),
    }, signal),
    installBuiltPlugin: (params, signal) => native.installBuiltPlugin(params, {
      has: name => input.hasExtension(name), owner: name => input.extensionOwner?.(name),
      beginReload: names => input.beginReloadExtensions ? input.beginReloadExtensions(names) : () => {},
      retire: names => input.retireExtensions(names),
    }, signal),
    rollbackPlugin: packageName => native.rollbackPlugin(input.dataRoot, packageName, {
      has: name => input.hasExtension(name), owner: name => input.extensionOwner?.(name),
      beginReload: names => input.beginReloadExtensions ? input.beginReloadExtensions(names) : () => {},
      retire: names => input.retireExtensions(names),
    }),
    removePlugin: packageName => native.removePlugin(input.dataRoot, packageName, {
      has: name => input.hasExtension(name), owner: name => input.extensionOwner?.(name), retire: names => input.retireExtensions(names),
    }),
    restorePluginUpdates: (root, host) => native.restorePluginUpdates(root, {
      has: name => input.hasExtension(name),
      owner: name => input.extensionOwner?.(name),
      retire: names => input.retireExtensions(names),
      ...(host ? {prepare: async (directory: string) => {
        const {bindPluginRuntimePeers} = await import('./plugin-runtime');
        await bindPluginRuntimePeers(directory, host.root);
      }} : {}),
    }),
    prepare: (params, caller) => input.prepare(params, caller),
    runAgent: (run, params, caller) => input.runAgent(run, params, caller),
    note: id => input.note(id),
    requireEngine: () => {
      const engine = input.requireEngine();
      return Object.freeze({
        get: (...args) => engine.get(...args),
        ...(engine.publishedFailure ? { publishedFailure: engine.publishedFailure.bind(engine) } : {}),
        ...(engine.recoverOutdatedPublications ? { recoverOutdatedPublications: engine.recoverOutdatedPublications.bind(engine) } : {}),
        activate: (...args) => engine.activate(...args),
        ...(engine.buildCandidate ? { buildCandidate: engine.buildCandidate.bind(engine) } : {}),
        ...(engine.commitCandidate ? { commitCandidate: engine.commitCandidate.bind(engine) } : {}),
        ...(engine.checkCandidate ? { checkCandidate: engine.checkCandidate.bind(engine) } : {}),
      } satisfies ReturnType<UpdatesCapabilities['requireEngine']>);
    },
    withNoteMaintenance: <T>(noteId: string, operation: () => Promise<T>) => input.withNoteMaintenance(noteId, operation),
    updateGuidance: () => guidancePath('playbooks/update.md'),
  } satisfies UpdatesCapabilities);
}
