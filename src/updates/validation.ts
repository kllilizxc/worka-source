import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { ActionProcess } from '../runtime/action-process';
import { normalizeNodeWorkerLaunch } from '../runtime/sandbox';
import { refKey } from '../runtime/host-adapter';
import { CoreStore } from '../core/store';
import { SqliteRecordStorage } from '../core/sqlite-record-storage';
import { NoteDocuments } from '../core/note-documents';
import type { RecordStorageCheck } from '../core/record-storage';
import type { JsonValue, RuntimeHost, ActionWorkerLaunch, StoreSnapshot } from '../runtime/types';
import type { CandidateBuild } from './types';
import type { NoteExecutableContract } from '@dsh-workbench/runtime/internal';
import { validateCapabilityChanges, ConnectionCompatibilityError, type CapabilityRetirement, type ConnectedRelationRequirement } from './capability-retirement';

export interface ValidationInput {
  host: RuntimeHost; worker: ActionWorkerLaunch; noteId: string; stateRef: string;
  state: { value: JsonValue; revision: string; updatedAt: string };
  config?: { value: JsonValue; revision: string; updatedAt: string };
  candidate: CandidateBuild; previousDataVersion?: string;
  initializeDefaults?: boolean; newModel?: boolean;
  /** Explicit synthetic preview configuration; ordinary first publication still uses model defaults. */
  previewConfig?: { [key: string]: JsonValue };
  /** Synthetic documents used only by the isolated publication validator, never for an installed note. */
  publicationFixture?: Array<{ collection: string; id: string; value: { [key: string]: JsonValue } }>;
  requiredActions: string[]; requiredQueries: string[];
  requiredEvents?: string[]; connections?: ConnectedRelationRequirement[];
  signal?: AbortSignal;
  retire?: CapabilityRetirement;
  spawnWorker?: RuntimeHost['subprocess']['spawn'];
  retainProcess?: boolean; onDiagnostic?: (error: Error) => void;
}
export interface ValidationProof {
  config: JsonValue; checks: string[];
  /** Read-only own state/config snapshots for isolated preview bridges. */
  read(ref: unknown): Promise<StoreSnapshot<any>>;
  contract?: NoteExecutableContract;
  /** Isolated SQLite source consumed by preparePublication, never by the live author worker. */
  documents?: NoteDocuments;
  process?: ActionProcess;
  assertCurrent(writtenRevisions?: Map<string,string>): Promise<void>;
  prepareLive(): Promise<void>;
  promote(): void;
  dispose(): Promise<void>;
}
/** Candidates run on a bounded streaming copy in a disposable SQLite database. */
export async function validateCandidate(input: ValidationInput): Promise<ValidationProof> {
  const { host, noteId, stateRef, candidate, signal, worker, spawnWorker, onDiagnostic } = input;
  if (input.publicationFixture !== undefined && !input.initializeDefaults) throw new Error('发布样例只能用于隔离的首次构建验证');
  if (input.publicationFixture !== undefined) {
    if (!Array.isArray(input.publicationFixture) || input.publicationFixture.length > 64 || Buffer.byteLength(JSON.stringify(input.publicationFixture)) > 64 * 1024) throw new Error('发布样例超出预算');
    const seen = new Set<string>();
    for (const row of input.publicationFixture) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).sort().join(',') !== 'collection,id,value' || typeof row.collection !== 'string' || !row.collection || typeof row.id !== 'string' || !row.id || !row.value || typeof row.value !== 'object' || Array.isArray(row.value)) throw new Error('无效发布样例');
      const key = JSON.stringify([row.collection, row.id]);
      if (seen.has(key)) throw new Error('发布样例包含重复记录');
      seen.add(key);
    }
  }
  const blocked = async (): Promise<never> => { throw new Error('候选验证禁止外部操作或修改真实数据'); };
  const snapshots = new Map<string, StoreSnapshot<any>>([[stateRef, structuredClone(input.state)], [`${noteId}:config`, structuredClone(input.config ?? { value: {}, revision: 'absent', updatedAt: input.state.updatedAt })]]);
  let live = false, bootstrapped = false, process: ActionProcess | undefined;
  let isolatedCore: CoreStore | undefined, isolatedDirectory: string | undefined, documents: NoteDocuments | undefined;
  let sourceChecks: readonly RecordStorageCheck[] = [];
  let cleaning: Promise<void> | undefined;
  const cleanup = () => cleaning ??= (async () => { await isolatedCore?.close(); if (isolatedDirectory) await rm(isolatedDirectory, { recursive: true, force: true }); })();
  const read = async (ref: unknown) => {
    const key = refKey(ref as never);
    if (key === `${noteId}:config` && isolatedCore) {
      const config = await isolatedCore.readRecord<JsonValue>('states', key);
      return { value: config?.value ?? {}, revision: config?.revision ?? 'absent', updatedAt: new Date(config?.updatedAt ?? 0).toISOString() };
    }
    const snapshot = snapshots.get(key);
    if (!snapshot) throw new Error('候选验证只能读取自己的元数据和配置');
    return structuredClone(snapshot);
  };
  const isolated: RuntimeHost = {
    ...host, admitNative: undefined, documents: undefined, invocations: undefined, triggers: undefined, stageEvent: undefined, lifecycle: undefined,
    db: undefined,
    resources: { read: blocked, hold: blocked },
    store: { ...host.store, read, readIfRevision: async (ref, revision) => { const snapshot = await read(ref); return snapshot.revision === revision ? { unchanged: true } : { snapshot }; },
      readMany: async refs => Promise.all(refs.map(async ref => ({ ref: refKey(ref), snapshot: await read(ref) }))), subscribe: blocked, update: blocked, mutate: blocked },
    agent: new Proxy({} as RuntimeHost['agent'], { get: () => blocked }),
    files: { put: blocked, read: blocked, info: blocked, remove: blocked },
    notes: { query: blocked, call: blocked, read: id => id === noteId ? host.notes.read(id) : blocked(), lookup: blocked, create: blocked, archive: blocked, restore: blocked },
    schedules: new Proxy({} as RuntimeHost['schedules'], { get: () => blocked }),
    notifications: new Proxy({} as RuntimeHost['notifications'], { get: () => blocked }),
    events: { publish: blocked }, extensions: undefined, quip: undefined, slack: undefined, previews: undefined,
    subprocess: { spawn: (spec, options) => {
      const launch = normalizeNodeWorkerLaunch(worker.command, worker.args);
      const args = spec.args ?? [], prefix = [...launch.args, worker.workerEntry, '--module', candidate.actionsEntry!, '--note-id', noteId, '--version', candidate.version];
      if (bootstrapped || spec.command !== worker.command || !prefix.every((value, index) => args[index] === value)) return blocked();
      bootstrapped = true; return (spawnWorker ?? host.subprocess.spawn)(spec, options);
    } },
  };
  const facade = new Proxy(isolated, { get: (_target, key) => (live ? host : isolated)[key as keyof RuntimeHost] });
  const proof: ValidationProof = {
    config: input.config?.value ?? {}, checks: [], read,
    assertCurrent: async () => { if (sourceChecks.length) await host.documents!.checkCopiedSource(sourceChecks); },
    prepareLive: async () => {},
    promote: () => { live = true; snapshots.clear(); void cleanup().catch(error => onDiagnostic?.(error instanceof Error ? error : new Error(String(error)))); },
    dispose: async () => { await process?.dispose({ drain: false }); await cleanup(); },
  };
  if (!candidate.actionsEntry) {
    if (input.previousDataVersion) throw new Error('候选缺少可执行模型更新契约，无法验证已发布数据版本');
    if (input.retire) throw new Error('能力退役需要可验证的后台契约');
    if (input.requiredActions.length || input.requiredQueries.length || input.requiredEvents?.length) {
      const affected = [...new Set((input.connections ?? []).map(c => c.name))];
      if (affected.length) throw new ConnectionCompatibilityError(`候选缺少已声明的后台能力，受影响的连线：${affected.join('、')}`, affected);
      throw new Error('候选缺少已声明的后台能力');
    }
    proof.checks = ['静态便笺入口']; return proof;
  }
  const abort = () => { void process?.dispose({ drain: false }); };
  signal?.addEventListener('abort', abort, { once: true });
  const deadline = setTimeout(abort, 120_000);
  try {
    signal?.throwIfAborted();
    isolatedDirectory = await mkdtemp(join(tmpdir(), 'worka-candidate-'));
    isolatedCore = await CoreStore.open(new SqliteRecordStorage({ path: join(isolatedDirectory, 'candidate.sqlite'), workerPath: join(dirname(worker.workerEntry), 'record-worker.js') }));
    documents = new NoteDocuments(isolatedCore); isolated.documents = documents; proof.documents = documents;
    if (!input.initializeDefaults) {
      if (!host.documents) throw new Error('候选验证需要原生集合存储');
      sourceChecks = await host.documents.copyNoteTo(documents, noteId);
      if (input.newModel && sourceChecks.some(check => check.key === `${noteId}/$documents/model` && check.expectedRevision !== null))
        throw new Error('当前发布缺少数据版本，无法验证更新');
    }
    await isolatedCore.commitRecords([{ table: 'states', key: `${noteId}:config`, expectedRevision: null, value: input.config?.value ?? {} }]);
    process = new ActionProcess({ host: facade, note: { id: noteId, version: candidate.version, stateRef }, actionsEntry: candidate.actionsEntry, capabilityAbi: candidate.capabilityAbi,
      worker, invokeTimeoutMs: 30_000, queryTimeoutMs: 30_000, onDiagnostic });
    const { contract } = await process.start({ signal });
    validateCapabilityChanges({
      actions: input.requiredActions,
      queries: input.requiredQueries,
      events: input.requiredEvents,
      connections: input.connections,
    }, {
      actions: contract.actions.map(action => action.name),
      queries: contract.queries.map(query => query.name),
      events: (contract.events ?? []).map(event => event.name),
    }, input.retire);
    if (!contract?.update) throw new Error('候选需要可执行模型更新契约，不能仅凭编译成功激活');
    proof.contract = contract;
    if (!input.initializeDefaults && !input.newModel) {
      if (!input.previousDataVersion) throw new Error('当前发布缺少数据版本，无法验证更新');
      if (contract.update.dataVersion !== input.previousDataVersion) throw new Error('候选数据版本与当前发布不一致，无法验证更新');
    }
    await documents.bindCandidateModel(noteId, contract.update.dataVersion, contract.model?.collections ?? {});
    if (input.initializeDefaults) {
      if (contract.model?.config) {
        const previous = (await isolatedCore.readRecord('states', `${noteId}:config`))!;
        await isolatedCore.commitRecords([{ table: 'states', key: previous.key, expectedRevision: previous.revision, value: input.previewConfig ?? contract.model.config.defaults }]);
      }
      if (input.publicationFixture?.length) {
        const seed = await documents.begin({ noteId, codeVersion: candidate.version, dataVersion: contract.update.dataVersion,
          mode: 'mutation', invocationId: 'publication-fixture', operation: {name:'publication.fixture',input:{}}, collections: contract.model?.collections ?? {} });
        for (const row of input.publicationFixture) await seed.put(row.collection, row.id, row.value);
        await seed.commit(null);
      }
    }
    await documents.validateRows(noteId);
    // Complete the candidate's optional indexes before its declared checks run.
    const publication = await documents.preparePublication({ noteId, dataVersion: contract.update.dataVersion, collections: contract.model?.collections ?? {}, signal });
    try { await isolatedCore.commitRecords(publication.writes, { checks: publication.checks }); await publication.complete(); }
    catch (error) { await publication.abort(); throw error; }
    await process.validateModel();
    for (const name of contract.update.checks) { signal?.throwIfAborted(); if (await process.checkModel(name) !== true) throw new Error(`候选验证失败：${name}`); }
    proof.config = (await isolatedCore.readRecord<JsonValue>('states', `${noteId}:config`))?.value ?? {};
    proof.checks = ['原生集合逐行模型校验', ...contract.update.checks];
    await proof.assertCurrent();
    if (input.retainProcess) proof.process = process;
    else await process.dispose({ drain: false });
    return proof;
  } catch (error) { await process?.dispose({ drain: false }); await cleanup(); throw signal?.aborted ? signal.reason : error; }
  finally { clearTimeout(deadline); signal?.removeEventListener('abort', abort); }
}
