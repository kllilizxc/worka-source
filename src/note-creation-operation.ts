import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { noteConfigRef } from '@dsh-workbench/runtime/internal';
import { canonicalJson } from './canonical-json';
import type { CoreStore } from './core/store';
import type { RecordCommitWrite, RecordSnapshot } from './core/types';
import type { Caller } from './application/contracts';
import { text } from './service-helpers';
import { withNoteLifecycle } from './note-lifecycle';
import { unchecked, type CompactChecker, type CompactCheckResult } from './runtime/compact-check';
import { removeUnpinnedNoteBuilds } from '../scripts/app-backup.mjs';

/** Explicit application ports; the composition root is never a dependency. */
export interface NoteCreationRecoveryCapabilities {
  readonly core: import('./core/store').CoreStore;
  readonly dataRoot: string;
  readonly desktopSources?: import('./desktop-source-project').DesktopSourceProjects;
  readonly engine?: import('./application/contracts').CodeEngine | undefined;
}

const PREFIX = 'note:create:';
interface CreationOperation {
  version: 1;
  requestId: string;
  noteId: string;
  fingerprint: string;
  stateRef: string;
  ownsState: boolean;
  phase: 'pending' | 'rolled-back' | 'complete';
  activationStarted?: boolean;
  /** The market is removing this still-hidden draft after its creation receipt completed. */
  discardingImport?: boolean;
  activationError?: string;
  authorDirectory?: string;
  ownsAuthorDirectory?: boolean;
  desktopId?: string;
  /** Reserved with completion; a replay cannot check a newer activation instead. */
  checkVersion?: string;
  /** Diagnostic only. Absence after completion permits recovery on request replay. */
  check?: CompactCheckResult;
}
type CreationApp = Pick<NoteCreationRecoveryCapabilities, 'core' | 'dataRoot' | 'engine' | 'desktopSources'>;
const queues = new WeakMap<CoreStore, Map<string, Promise<unknown>>>();
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const creationKey = (requestId: string, caller: Caller) =>
  PREFIX + hash({requestId, kind:caller.kind, sessionId:caller.sessionId, noteId:caller.noteId});

/** Reopen only the creation this import owns, so a retry can reuse its reserved ID. */
export async function discardHiddenImport(app: CreationApp & {providerDependencies?: Pick<import('./provider-dependencies').ProviderDependencies,'release'>}, request: Record<string, unknown> & {requestId:string}) {
  const {requestId,...payload} = request;
  const key = creationKey(requestId, {kind:'user'});
  const receipt = await app.core.readRecord<CreationOperation>('records', key);
  if (!receipt || receipt.value.fingerprint !== hash(payload)) return;
  return withNoteLifecycle(receipt.value.noteId, async () => {
    const operation = await app.core.readRecord<CreationOperation>('records', key);
    if (!operation) return;
    const noteId = operation.value.noteId;
    const note = await app.core.getNote(noteId);
    if (note && !note.value.canvasHidden) return;
    if (operation.value.phase !== 'rolled-back') {
      if (!note && operation.value.phase === 'complete' && !operation.value.discardingImport) return; // Explicit deletion stays deleted.
      const pending = await app.core.updateRecord<CreationOperation>('records', key, current =>
        ({...current!, discardingImport:true, activationStarted:true}), {expectedRevision:operation.revision});
      await compensate(app, pending);
    }
    await app.providerDependencies?.release(noteId);
    return noteId;
  });
}

/** Only creation-owned rows/files are compensated; linked state remains owned by its original note. */
async function compensate(app: CreationApp, operation: RecordSnapshot<CreationOperation>) {
  const { noteId, stateRef, ownsState, activationStarted } = operation.value;
  const note = await app.core.getNote(noteId);
  const directory = operation.value.authorDirectory;
  if (operation.value.ownsAuthorDirectory === true && !directory) {
    throw new Error(`便笺创建恢复缺少已预留的目录：${noteId}`);
  }
  if (note && (!directory || note.value.codePath !== directory || note.value.stateRef !== stateRef)) {
    throw new Error(`便笺创建恢复身份不匹配：${noteId}`);
  }
  // A failed stop must leave the durable operation and its resources intact.
  if (activationStarted && note) await app.engine?.stop(noteId, { preserveView: false });
  if (operation.value.desktopId) await app.desktopSources?.unregisterNote(operation.value.desktopId, noteId);
  const keys: Array<[string, string]> = [
    ['notes', noteId], ['canvas_layouts', noteId], ['states', noteConfigRef(noteId)],
  ];
  // CoreStore creates state + note atomically. Without the owner, a failed
  // create cannot have left its state behind, and may have hit an existing ref.
  if (note && ownsState && stateRef !== noteConfigRef(noteId)) keys.push(['states', stateRef]);
  const writes: RecordCommitWrite[] = [];
  for (const [table, key] of keys) {
    if (table === 'states' && (await app.core.notesForState(key)).some(row => row.key !== noteId)) continue;
    const row = await app.core.readRecord(table, key);
    if (row) writes.push({ table, key, delete: true, expectedRevision: row.revision });
  }
  await app.core.commitRecords(writes, {
    scopes: [{ table: 'notes', prefix: '' }],
    verify: async () => {
      for (const row of writes) if (row.table === 'states' && (await app.core.notesForState(row.key)).some(owner => owner.key !== noteId))
        throw new Error('创建恢复遇到新共享状态引用，请重试');
    },
  });
  // Keep the journal until both storage and file cleanup have finished. A
  // restart may repeat either cleanup without losing the retry identity.
  for await (const row of app.core.scanRecords('note_db', { prefix: `${noteId}/`, filters: [{ field: 'owner', value: noteId }] }))
    await app.core.deleteRecord('note_db', row.key);
  for await (const row of app.core.scanRecords('records', { prefix: 'note-mutation/', filters: [{ field: 'noteId', value: noteId }] }))
    await app.core.deleteRecord('records', row.key);
  if (operation.value.ownsAuthorDirectory === true && directory) await rm(directory, { recursive: true, force: true });
  await removeUnpinnedNoteBuilds(app.dataRoot, noteId);
  await app.core.updateRecord<CreationOperation>('records', operation.key, current => ({ ...current!, phase: 'rolled-back', activationStarted: false, discardingImport: undefined }));
}

/** Run before note/runtime startup. No previous process can still own a runtime here. */
export async function recoverNoteCreations(app: CreationApp) {
  for await (const row of app.core.scanRecords<CreationOperation>('records', { prefix: PREFIX, filters: [{ field: 'phase', value: 'pending' }] })) {
    const value = row.value;
    if (value.version !== 1 || !/^[a-f0-9-]{36}$/.test(value.noteId) || !['pending', 'rolled-back', 'complete'].includes(value.phase)) {
      throw new Error(`无效的便笺创建恢复记录：${row.key}`);
    }
    if (value.phase === 'pending') await compensate(app, row);
  }
}

function creationResult(operation: CreationOperation) {
  return { id: operation.noteId, requestId: operation.requestId, activationError: operation.activationError,
    ...(operation.check ? { check: operation.check } : {}) };
}

export type NoteCreationOutcome = { activationError: string; activationVersion?: never } | { activationVersion: string; activationError?: never };

/** Still inside the creation queue, but outside installation/initialization compensation. */
async function afterCompletion(app: CreationApp, key: string, operation: CreationOperation, check?: CompactChecker) {
  const version = operation.checkVersion;
  if (!check || !version || operation.check) return creationResult(operation);
  let result: CompactCheckResult;
  try {
    if ((await app.core.getNote(operation.noteId))?.value.codeVersion !== version) {
      result = unchecked('便笺启用版本已变化，未检查原安装版本');
    } else {
      result = await check(operation.noteId, version);
      if ((await app.core.getNote(operation.noteId))?.value.codeVersion !== version)
        result = unchecked('检查期间便笺启用版本已变化');
      else if (result.version !== version && (result.version !== undefined || result.status !== 'unchecked' || result.screenshots || result.scenarios))
        result = unchecked('检查结果未绑定安装版本');
    }
  } catch (error) {
    result = unchecked(`安装后界面检查未完成：${error instanceof Error ? error.message : String(error)}`);
  }
  // Unchecked results identify the attempted version, not successful evidence.
  result = { ...result, version };
  try {
    const saved = await app.core.updateRecord<CreationOperation>('records', key, current => {
      if (current?.phase !== 'complete' || current.noteId !== operation.noteId || current.checkVersion !== version)
        throw new Error('安装回执已变化');
      return { ...current, check: current.check ?? result };
    });
    return creationResult(saved.value);
  } catch (error) {
    // A lost acknowledgement may already have saved the diagnostic. Otherwise
    // leave it incomplete for replay; never compensate a completed installation.
    const durable = await app.core.readRecord<CreationOperation>('records', key).catch(() => undefined);
    if (durable?.value.phase === 'complete' && durable.value.noteId === operation.noteId && durable.value.checkVersion === version && durable.value.check)
      return creationResult(durable.value);
    return { ...creationResult(operation), check: { ...unchecked(`安装已完成，但检查结果未保存：${error instanceof Error ? error.message : String(error)}`), version } };
  }
}

/** The per-create request ID is independent of a caller's whole agent run ID. */
export async function runNoteCreation(
  app: CreationApp,
  input: Record<string, unknown>,
  caller: Caller,
  state: { stateRef?: string; ownsState: boolean },
  create: (noteId: string, beforeActivation: () => Promise<void>, reserveDirectory: (directory: string, desktopId: string) => Promise<void>) => Promise<void | NoteCreationOutcome>,
  initialize?: (noteId: string, completion: RecordCommitWrite) => Promise<void>,
  check?: CompactChecker,
) {
  const requestId = input.requestId === undefined
    ? caller.kind === 'agent' && caller.sessionId && caller.toolCallId ? `tool:${caller.toolCallId}` : randomUUID()
    : text(input.requestId, 'requestId');
  // An agent session can acquire a note binding while this operation runs. Its
  // durable identity is the session, not the mutable derived note binding.
  const key = creationKey(requestId, caller.kind === 'agent' && caller.sessionId ? { ...caller, noteId: undefined } : caller);
  const legacyKey = creationKey(requestId, caller);
  const { requestId: _requestId, ...payload } = input;
  const fingerprint = hash(payload);
  let queue = queues.get(app.core);
  if (!queue) queues.set(app.core, queue = new Map());
  const previous = queue.get(key) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(async () => {
    let operation = await app.core.readRecord<CreationOperation>('records', key);
    // Retain receipts created before session-bound identities were normalized.
    const operationKey = !operation && legacyKey !== key && await app.core.readRecord<CreationOperation>('records', legacyKey) ? legacyKey : key;
    if (operationKey !== key) operation = await app.core.readRecord<CreationOperation>('records', operationKey);
    if (operation && operation.value.fingerprint !== fingerprint) throw new Error('该 requestId 已用于另一份便笺创建请求');
    if (operation?.value.phase === 'complete') {
      if (!await app.core.getNote(operation.value.noteId)) throw new Error('该请求创建的便笺已删除；新建便笺请使用新的 requestId');
      return afterCompletion(app, operationKey, operation.value, check);
    }
    if (operation?.value.phase === 'pending') await compensate(app, operation);
    if (!operation) {
      const noteId = randomUUID();
      operation = await app.core.writeRecord<CreationOperation>('records', operationKey, {
        version: 1, requestId, noteId, fingerprint, stateRef: state.stateRef ?? `${noteId}:state`, ownsState: state.ownsState, ownsAuthorDirectory: false, phase: 'pending',
      }, { expectedRevision: null });
    } else {
      operation = await app.core.updateRecord<CreationOperation>('records', operationKey, current => ({ ...current!, phase: 'pending', activationStarted: false, authorDirectory: undefined, desktopId: undefined, ownsAuthorDirectory: false }));
    }
    let completed: CreationOperation;
    try {
      const outcome = await create(operation.value.noteId, async () => {
        operation = await app.core.updateRecord<CreationOperation>('records', operationKey, current => ({ ...current!, activationStarted: true }));
      }, async (directory, desktopId) => {
        // Project reservations claim nothing until exclusive mkdir succeeds.
        operation = await app.core.updateRecord<CreationOperation>('records', operationKey, current => ({ ...current!, ownsAuthorDirectory: false }));
        await mkdir(dirname(directory), { recursive: true });
        // Never claim an existing project directory as creation-owned.
        await mkdir(directory);
        try {
          operation = await app.core.updateRecord<CreationOperation>('records', operationKey, current => ({ ...current!, authorDirectory: directory, desktopId, ownsAuthorDirectory: true }));
        } catch (error) {
          // No author bytes have been written yet. Preserve anything another writer added.
          const { rmdir } = await import('node:fs/promises');
          await rmdir(directory).catch(() => undefined);
          throw error;
        }
      });
      // Use the journaled commit, not a single ambiguous KV write: a thrown
      // completion marker must not turn a compensated operation into a success.
      completed = { ...operation.value, phase: 'complete',
        ...(outcome?.activationError !== undefined ? { activationError: outcome.activationError } : {}),
        ...(check && outcome?.activationVersion ? { checkVersion: outcome.activationVersion } : {}) };
      const completion: RecordCommitWrite = { table: 'records', key: operationKey, value: completed, expectedRevision: operation.revision };
      if (initialize) await initialize(operation.value.noteId, completion);
      else await app.core.commitRecords([completion]);
    } catch (error) {
      // A lost acknowledgement after the final journal commit is already a successful save.
      const durable = await app.core.readRecord<CreationOperation>('records', operationKey);
      if (durable?.value.phase === 'complete') completed = durable.value;
      else {
        try { await compensate(app, operation); }
        catch (recoveryError) { throw new AggregateError([error, recoveryError], `便笺创建未完成，恢复后可用 requestId ${requestId} 重试`); }
        throw new Error(`便笺创建失败，可用 requestId ${requestId} 重试：${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
    return afterCompletion(app, operationKey, completed, check);
  });
  queue.set(key, task);
  try { return await task; }
  finally { if (queue.get(key) === task) queue.delete(key); }
}
