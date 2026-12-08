import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OperationRejectedError } from '@dsh-workbench/runtime/internal';
import type { RecordCollection, RecordCollectionQuery, RecordCollectionScope } from '../core/record-collection';
import type { RecordStorageStats } from '../core/record-storage';
import { RevisionConflictError } from '../core/store-errors';
import type { RecordSnapshot, RecordWriteOptions, SubscriptionCallback, SubscriptionEvent, SubscriptionOptions } from '../core/types';
import type { Extension, ProviderInitializer } from '../extensions';
import * as hostExports from '../host';
import type { WorkaExtensionHost } from '../host';
import type { MediaFile } from '../media-capabilities';
import type { CommandDefinition } from '../resources/commands';
import { canonical, type ResourceContext, type ResourceDefinition, type ResourceDisposer, type ResourceNote, type ResourceRequest, type ResourceScope, type ResourceValue } from '../resources/types';
import { RpcError, RpcPeer, createLineRpcTransport } from './rpc';
import { bindStdioWorkerProcess, onReadableDisconnect } from './stdio-worker-lifecycle';
import type { ManagedProcess, ManagedProcessSpec, ProcessReadable, ProcessWritable } from './types';

export interface SerializedProviderDescriptor {
  readonly externalMethods?: readonly string[];
  readonly template?: string;
  readonly contextLines?: readonly string[];
  readonly hasExportContent?: boolean;
  readonly hasImportContent?: boolean;
  readonly initializers: readonly string[];
  readonly resources: Record<string, {
    readonly version: string;
    readonly access?: 'owner';
    readonly cacheScope?: 'caller' | 'note' | 'workspace';
    readonly durable?: boolean;
    readonly hasQuery: boolean;
    readonly hasQuerySubscribe: boolean;
    readonly hasRefresh: boolean;
    readonly hasSubscribe: boolean;
    readonly poll?: {
      readonly intervalMs: number;
      readonly dynamicInterval?: boolean;
      readonly maxBackoffMs?: number;
      readonly jitter?: boolean;
    };
  }>;
  readonly commands: Record<string, {
    readonly concurrency?: 'serial' | 'reject';
    readonly hasReconcile: boolean;
    readonly idempotent?: boolean | 'dynamic';
  }>;
  readonly synchronizers: Record<string, {
    readonly version: string;
    readonly intervalMs: number;
    readonly maxBackoffMs?: number;
    readonly jitter?: boolean;
  }>;
}

function insideDir(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

async function stageMediaFileLocal(sourcePath: string, cacheDir: string, maxBytes = 64 * 1024 * 1024): Promise<{ path: string; size: number }> {
  const actual = await realpath(sourcePath);
  const info = await stat(actual);
  if (!info.isFile()) throw new Error('媒体资源必须是普通文件');
  if (info.size > maxBytes) throw new Error('媒体文件超过允许大小上限');
  await mkdir(cacheDir, { recursive: true });
  const ext = extname(actual).slice(0, 16).replace(/[^.A-Za-z0-9_-]/g, '');
  const key = createHash('sha256').update(JSON.stringify([actual, info.size, info.mtimeMs, info.ctimeMs])).digest('hex');
  const destination = resolve(cacheDir, `${key}${ext}`);
  try {
    const cached = await stat(destination);
    if (cached.isFile() && cached.size === info.size) return { path: destination, size: info.size };
  } catch {}
  const temp = resolve(cacheDir, `.stage-${process.pid}-${randomUUID()}${ext}`);
  try {
    await copyFile(actual, temp);
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return { path: destination, size: info.size };
}

export function runExternalFsWorker(stdin: ProcessReadable, stdout: ProcessWritable) {
  const peer = new RpcPeer(createLineRpcTransport(stdin, stdout));
  const watchers = new Map<string, FSWatcher>();
  let shutdownTask: Promise<void> | undefined;
  const shutdown = () => shutdownTask ??= (async () => {
    offDisconnect();
    for (const watcher of watchers.values()) {
      try { watcher.close(); } catch {}
    }
    watchers.clear();
    await peer.close(new Error('External FS worker disconnected')).catch(() => {});
  })();
  const offDisconnect = onReadableDisconnect(stdin, () => {
    void shutdown();
  });
  peer.setRequestHandler(async (method, params) => {
    const args = (params ?? {}) as Record<string, any>;
    switch (method) {
      case 'fs.realpath':
        return { path: await realpath(String(args.path)) };
      case 'fs.realpathAll':
        return { paths: await Promise.all((args.paths as string[]).map(item => realpath(String(item)))) };
      case 'fs.stat': {
        const info = await stat(String(args.path));
        return {
          isFile: info.isFile(),
          isDirectory: info.isDirectory(),
          isSymbolicLink: info.isSymbolicLink(),
          size: info.size,
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          ino: Number(info.ino),
        };
      }
      case 'fs.readTextFile': {
        const target = String(args.path);
        const maxBytes = typeof args.maxBytes === 'number' ? args.maxBytes : 2 * 1024 * 1024;
        const info = await stat(target);
        if (info.size > maxBytes) throw Object.assign(new Error('FILE_TOO_LARGE'), { code: 'EFBIG', size: info.size });
        const bytes = await readFile(target);
        if (bytes.length > maxBytes) throw Object.assign(new Error('FILE_TOO_LARGE'), { code: 'EFBIG', size: bytes.length });
        return {
          content: bytes.toString('utf8'),
          byteLength: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        };
      }
      case 'fs.stageMedia':
        return stageMediaFileLocal(String(args.sourcePath), String(args.cacheDir), typeof args.maxBytes === 'number' ? args.maxBytes : undefined);
      case 'fs.watch': {
        const watchId = String(args.watchId);
        const root = await realpath(resolve(String(args.lexicalRoot)));
        const watcher = watch(root, { recursive: Boolean(args.recursive) }, (_event, changed) => {
          peer.notify('fs.watchEvent', { watchId, path: changed === null ? null : resolve(root, String(changed)) });
        });
        watcher.on('error', error => {
          watcher.close();
          watchers.delete(watchId);
          peer.notify('fs.watchEvent', { watchId, path: null, error: error.message });
        });
        watchers.set(watchId, watcher);
        return { root };
      }
      case 'fs.unwatch': {
        const watchId = String(args.watchId);
        watchers.get(watchId)?.close();
        watchers.delete(watchId);
        return { closed: true };
      }
      default:
        throw new Error(`Unknown external fs worker method: ${method}`);
    }
  });
  return { shutdown };
}

function registerHostModuleHooks() {
  const specifiers = new Set(['@realiz3r/worka/host']);
  const bun = (globalThis as { Bun?: { plugin(plugin: { name: string; setup(build: { module(name: string, load: () => { exports: Record<string, unknown>; loader: 'object' }): void }): void }): void } }).Bun;
  if (bun) {
    bun.plugin({
      name: 'worka-provider-host',
      setup(build) {
        for (const name of specifiers) build.module(name, () => ({ exports: { ...hostExports }, loader: 'object' }));
      },
    });
    return;
  }
  const key = 'worka.provider.worker.host';
  Reflect.set(globalThis, Symbol.for(key), hostExports);
  const source = Object.keys(hostExports).filter(name => /^[A-Za-z_$][\w$]*$/.test(name))
    .map(name => `export const ${name} = globalThis[Symbol.for(${JSON.stringify(key)})][${JSON.stringify(name)}];`).join('\n');
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifiers.has(specifier) ? { url, shortCircuit: true } : nextResolve(specifier, context);
    },
  });
}

function spawnLocalSubprocess(spec: ManagedProcessSpec, defaultCwd: string): Promise<ManagedProcess> {
  const child = spawn(spec.command, spec.args ?? [], {
    cwd: spec.cwd ?? defaultCwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let inputError: Error | undefined;
  child.stdin.on('error', error => { inputError = error; });
  const done = new Promise<{ code: number | null; signal?: string }>(resolveDone => {
    child.once('exit', (code, signal) => resolveDone({ code, ...(signal ? { signal } : {}) }));
    child.once('error', () => resolveDone({ code: 1 }));
  });
  return Promise.resolve({
    stdin: {
      write: chunk => new Promise<void>((resolveWrite, rejectWrite) => {
        if (inputError) { rejectWrite(inputError); return; }
        child.stdin.write(chunk, error => error ? rejectWrite(error) : resolveWrite());
      }),
      end: () => { if (!child.stdin.destroyed) child.stdin.end(); },
    },
    stdout: child.stdout,
    stderr: child.stderr,
    wait: () => done,
    kill: async () => {
      try { child.kill('SIGTERM'); } catch {}
      await Promise.race([done, new Promise<void>(r => setTimeout(r, 1_500))]);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
      await done;
    },
  });
}

const RPC_UNDEFINED_SENTINEL = '__workaRpcUndefined__';
const RPC_SIGNAL_SENTINEL = '__workaRpcSignal__';

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return value instanceof AbortSignal
    || (typeof value === 'object' && value !== null && typeof (value as AbortSignal).aborted === 'boolean' && typeof (value as AbortSignal).addEventListener === 'function');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function trimTrailingUndefined(items: readonly unknown[]): unknown[] {
  let end = items.length;
  while (end > 0 && items[end - 1] === undefined) end--;
  return items.slice(0, end);
}

export function encodeWorkerRpcPayload(value: unknown, signals: AbortSignal[], inArray = false): unknown {
  if (value === undefined) {
    return inArray ? { [RPC_UNDEFINED_SENTINEL]: true } : undefined;
  }
  if (isAbortSignalLike(value)) {
    value.throwIfAborted();
    signals.push(value);
    return { [RPC_SIGNAL_SENTINEL]: true };
  }
  if (Array.isArray(value)) {
    return value.map(item => encodeWorkerRpcPayload(item, signals, true));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      out[key] = encodeWorkerRpcPayload(item, signals, false);
    }
    return out;
  }
  return value;
}

export function decodeWorkerRpcPayload(value: unknown, signal?: AbortSignal): unknown {
  if (Array.isArray(value)) {
    return value.map(item => decodeWorkerRpcPayload(item, signal));
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1) {
      if (keys[0] === RPC_UNDEFINED_SENTINEL && value[RPC_UNDEFINED_SENTINEL] === true) return undefined;
      if (keys[0] === RPC_SIGNAL_SENTINEL && value[RPC_SIGNAL_SENTINEL] === true) return signal;
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = decodeWorkerRpcPayload(item, signal);
    }
    return out;
  }
  return value;
}

function withDerivedNoteActions<T>(snapshot: T): T {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const record = snapshot as { value?: Record<string, any> };
  if (!record.value || typeof record.value !== 'object' || record.value.actions !== undefined) return snapshot;
  const contractActions = record.value.capabilityContract?.actions;
  if (!Array.isArray(contractActions)) return snapshot;
  const actions = contractActions
    .map((item: any) => item?.name)
    .filter((name: unknown): name is string => typeof name === 'string' && name.length > 0);
  return { ...snapshot, value: { ...record.value, actions } };
}

function unwrapRpcError(error: unknown): never {
  if (error instanceof RpcError) {
    if (error.code === 'WORKA_OPERATION_REJECTED') throw new OperationRejectedError(error.message);
    if (error.code === 'revision-conflict') throw new RevisionConflictError('records', '', undefined, undefined);
  }
  throw error;
}

export async function runProviderModuleWorker(
  modulePath: string,
  stdin: ProcessReadable,
  stdout: ProcessWritable,
) {
  registerHostModuleHooks();
  const peer = new RpcPeer(createLineRpcTransport(stdin, stdout));
  const providers = new Map<string, Extension>();
  const mediaResolvers = new Map<string, (input: Record<string, unknown>) => Promise<MediaFile>>();
  const subscriptions = new Map<string, ResourceDisposer>();
  const coreSubscriptions = new Map<string, SubscriptionCallback>();
  const recordSubscriptions = new Map<string, (change: { key: string; revision: string }) => void | Promise<void>>();
  const cordisListeners = new Map<string, Set<(...args: any[]) => unknown>>();
  const subscribedCordisEvents = new Set<string>();
  const runningAgentIds = new Set<string>();
  const activeCalls = new Map<string, AbortController>();
  const hostQueryCallContext = new AsyncLocalStorage<string>();
  const effectDisposers: Array<() => unknown | Promise<unknown>> = [];
  const localProcesses = new Set<ManagedProcess>();
  let pendingInitTasks: Promise<unknown>[] | undefined;
  let shutdownPromise: Promise<unknown[]> | undefined;

  const shutdownProviders = () => shutdownPromise ??= (async () => {
    const errors: unknown[] = [];
    for (const controller of activeCalls.values()) {
      try { controller.abort(new Error('Provider worker shutting down')); } catch {}
    }
    activeCalls.clear();
    for (const sub of [...subscriptions.values()]) {
      try { await sub(); } catch (error) { errors.push(error); }
    }
    subscriptions.clear();
    for (const dispose of effectDisposers.splice(0).reverse()) {
      try { await dispose(); } catch (error) { errors.push(error); }
    }
    for (const provider of [...providers.values()]) {
      try { await provider.beginClose?.(); } catch (error) { errors.push(error); }
      try { await provider.close(); } catch (error) { errors.push(error); }
    }
    providers.clear();
    await Promise.allSettled([...localProcesses].map(proc => Promise.resolve().then(() => proc.kill())));
    localProcesses.clear();
    return errors;
  })();

  let closedPromise: Promise<void> | undefined;
  const shutdown = () => closedPromise ??= (async () => {
    offDisconnect();
    await shutdownProviders().catch(() => {});
    await peer.close(new Error('Provider worker disconnected')).catch(() => {});
  })();

  const offDisconnect = onReadableDisconnect(stdin, () => {
    void shutdown();
  });
  let dataRoot = '';
  let workspaceRoot = '';
  let wechatBootstrapHome = '';
  let workerId = '';
  let mediaSecret = Buffer.alloc(0);

  const trackInit = <T>(task: Promise<T>): Promise<T> => {
    if (pendingInitTasks) pendingInitTasks.push(task);
    return task;
  };

  const callHost = async <T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> => {
    const normalized = isPlainObject(params) && Array.isArray(params.args)
      ? { ...params, args: trimTrailingUndefined(params.args) }
      : params;
    const signals: AbortSignal[] = signal ? [signal] : [];
    const encoded = encodeWorkerRpcPayload(normalized, signals);
    const combinedSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    const hostCallId = combinedSignal ? randomUUID() : undefined;
    const ambientCallId = hostQueryCallContext.getStore();
    const payload = (hostCallId || ambientCallId) && isPlainObject(encoded)
      ? { ...encoded, ...(hostCallId ? { hostCallId } : {}), ...(ambientCallId ? { ambientCallId } : {}) }
      : encoded;
    const onAbort = combinedSignal && hostCallId
      ? () => { peer.notify('host.call.abort', { hostCallId }); }
      : undefined;
    combinedSignal?.addEventListener('abort', onAbort!, { once: true });
    try {
      return await peer.request<T>(method, payload, combinedSignal ? { signal: combinedSignal } : undefined);
    } catch (error) {
      unwrapRpcError(error);
    } finally {
      if (onAbort && combinedSignal) combinedSignal.removeEventListener('abort', onAbort);
    }
  };

  const remoteCore = {
    subscribe(tableOrCallback: string | SubscriptionCallback, maybeCallback?: SubscriptionCallback | SubscriptionOptions, maybeOptions?: SubscriptionOptions) {
      const table = typeof tableOrCallback === 'string' ? tableOrCallback : undefined;
      const callback = (typeof tableOrCallback === 'function' ? tableOrCallback : maybeCallback) as SubscriptionCallback;
      const options = (typeof tableOrCallback === 'function' ? maybeCallback : maybeOptions) as SubscriptionOptions | undefined;
      const subId = randomUUID();
      coreSubscriptions.set(subId, callback);
      void peer.request('host.core.subscribe', { subId, table, options }).catch(() => { coreSubscriptions.delete(subId); });
      return () => {
        if (!coreSubscriptions.delete(subId)) return;
        void peer.request('host.core.unsubscribe', { subId }).catch(() => {});
      };
    },
    readRecord: <T = unknown>(table: string, key: string) => callHost<RecordSnapshot<T> | undefined>('host.core.call', { op: 'readRecord', args: [table, key] }),
    readProjected: <T = unknown>(table: string, key: string, pointer: string) => callHost('host.core.call', { op: 'readProjected', args: [table, key, pointer] }) as Promise<any>,
    writeRecord: <T = unknown>(table: string, key: string, value: T, options?: RecordWriteOptions) =>
      callHost<RecordSnapshot<T>>('host.core.call', { op: 'writeRecord', args: options === undefined ? [table, key, value] : [table, key, value, options] }),
    async updateRecord<T = unknown>(table: string, key: string, updater: (value: T | undefined, current: RecordSnapshot<T> | undefined) => T | Promise<T>, options?: RecordWriteOptions & { adopt?: boolean }): Promise<RecordSnapshot<T>> {
      for (let attempt = 0; attempt < 8; attempt++) {
        const current = await remoteCore.readRecord<T>(table, key);
        if (options?.expectedRevision !== undefined && (current?.revision ?? null) !== options.expectedRevision) {
          throw new RevisionConflictError(table, key, options.expectedRevision, current);
        }
        const next = await updater(current ? structuredClone(current.value) : undefined, current);
        try {
          return await remoteCore.writeRecord<T>(table, key, next, { ...options, expectedRevision: current?.revision ?? null });
        } catch (error) {
          if (error instanceof RevisionConflictError && options?.expectedRevision === undefined && attempt < 7) continue;
          throw error;
        }
      }
      throw new RevisionConflictError(table, key, undefined, undefined);
    },
    deleteRecord: (table: string, key: string, options?: RecordWriteOptions) =>
      callHost<boolean>('host.core.call', { op: 'deleteRecord', args: options === undefined ? [table, key] : [table, key, options] }),
    queryRecords: <T = unknown>(table: string, query?: unknown) =>
      callHost<any>('host.core.call', { op: 'queryRecords', args: query === undefined ? [table] : [table, query] }),
    statRecords: (table: string, query?: unknown) =>
      callHost<any>('host.core.call', { op: 'statRecords', args: query === undefined ? [table] : [table, query] }),
    archiveNote: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'archiveNote', args }),
    getLayout: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'getLayout', args }),
    setLayout: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'setLayout', args }),
    notesForState: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'notesForState', args }),
    getSession: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'getSession', args }),
    desktopRunnable: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'desktopRunnable', args }),
    getNote: async (...args: unknown[]) => withDerivedNoteActions(await callHost<any>('host.core.call', { op: 'getNote', args })),
    listNotes: async (...args: unknown[]) => {
      const rows = await callHost<any>('host.core.call', { op: 'listNotes', args });
      return Array.isArray(rows) ? rows.map(withDerivedNoteActions) : rows;
    },
    updateNote: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'updateNote', args }),
    updateNoteState: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'updateNoteState', args }),
    patchNoteState: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'patchNoteState', args }),
    updateSession: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'updateSession', args }),
    getExecution: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'getExecution', args }),
    listSchedules: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'listSchedules', args }),
    pauseSchedule: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'pauseSchedule', args }),
    listNotificationProjected: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'listNotificationProjected', args }),
    listNotifications: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'listNotifications', args }),
    getNotification: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'getNotification', args }),
    resolveNotification: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'resolveNotification', args }),
    archiveNotification: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'archiveNotification', args }),
    clearNotification: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'clearNotification', args }),
    upsertNotification: (...args: unknown[]) => callHost<any>('host.core.call', { op: 'upsertNotification', args }),
  };

  function makeResourceContext(callId: string, scope: ResourceScope, signal: AbortSignal): ResourceContext {
    return {
      signal,
      scope,
      note: () => callHost<ResourceNote | undefined>('host.resource.contextNote', { callId }),
      read: <T extends ResourceValue = ResourceValue>(request: ResourceRequest) => callHost<T>('host.resource.contextRead', { callId, request }),
    };
  }

  function serializeProvider(provider: Extension): SerializedProviderDescriptor {
    const resources: SerializedProviderDescriptor['resources'] = {};
    for (const [key, def] of Object.entries(provider.resources ?? {})) {
      let interval: number | undefined;
      let dynamicInterval = false;
      if (def.poll) {
        if (typeof def.poll.intervalMs === 'function') {
          dynamicInterval = true;
          try {
            const evaluated = def.poll.intervalMs({} as ResourceValue, undefined);
            interval = Number.isFinite(evaluated) ? evaluated : 60_000;
          } catch {
            interval = 60_000;
          }
        } else {
          interval = def.poll.intervalMs;
        }
      }
      resources[key] = {
        version: def.version,
        ...(def.access ? { access: def.access } : {}),
        ...(def.cacheScope ? { cacheScope: def.cacheScope } : {}),
        ...(def.durable !== undefined ? { durable: def.durable } : {}),
        hasQuery: Boolean(def.query),
        hasQuerySubscribe: Boolean(def.query?.subscribe),
        hasRefresh: Boolean(def.refresh),
        hasSubscribe: Boolean(def.subscribe),
        ...(def.poll && interval !== undefined ? {
          poll: {
            intervalMs: Math.max(100, interval),
            ...(dynamicInterval ? { dynamicInterval: true } : {}),
            ...(def.poll.maxBackoffMs !== undefined ? { maxBackoffMs: def.poll.maxBackoffMs } : {}),
            ...(def.poll.jitter !== undefined ? { jitter: def.poll.jitter } : {}),
          },
        } : {}),
      };
    }
    const commands: SerializedProviderDescriptor['commands'] = {};
    for (const [key, def] of Object.entries(provider.commands ?? {})) {
      commands[key] = {
        ...(def.concurrency ? { concurrency: def.concurrency } : {}),
        hasReconcile: Boolean(def.reconcile),
        ...(typeof def.idempotent === 'boolean' ? { idempotent: def.idempotent } : typeof def.idempotent === 'function' ? { idempotent: 'dynamic' } : {}),
      };
    }
    const synchronizers: SerializedProviderDescriptor['synchronizers'] = {};
    for (const [key, def] of Object.entries(provider.synchronizers ?? {})) {
      let interval: number;
      if (typeof def.intervalMs === 'function') {
        try {
          const evaluated = def.intervalMs(Date.now());
          interval = Number.isFinite(evaluated) ? evaluated : 60_000;
        } catch {
          interval = 60_000;
        }
      } else {
        interval = def.intervalMs;
      }
      synchronizers[key] = {
        version: def.version,
        intervalMs: Math.max(100, interval),
        ...(def.maxBackoffMs !== undefined ? { maxBackoffMs: def.maxBackoffMs } : {}),
        ...(def.jitter !== undefined ? { jitter: def.jitter } : {}),
      };
    }
    const staticContext = Array.isArray((provider as Extension & { contextLines?: readonly string[] }).contextLines)
      ? (provider as Extension & { contextLines?: readonly string[] }).contextLines
      : undefined;
    return {
      ...(provider.externalMethods ? { externalMethods: [...provider.externalMethods] } : {}),
      ...(typeof provider.template === 'string' ? { template: provider.template } : {}),
      ...(staticContext ? { contextLines: [...staticContext] } : {}),
      ...(typeof provider.exportContent === 'function' ? { hasExportContent: true } : {}),
      ...(typeof provider.importContent === 'function' ? { hasImportContent: true } : {}),
      initializers: Object.keys(provider.initializers ?? {}),
      resources,
      commands,
      synchronizers,
    };
  }

  function validateRecordScope(input: RecordCollectionScope): RecordCollectionScope {
    for (const field of ['owner', 'collection', 'storagePrefix'] as const) {
      const value = input?.[field];
      if (typeof value !== 'string' || !value || value.includes('\0') || value.length > 2048) {
        throw new TypeError(`Record scope ${field} must be a nonempty string of at most 2048 UTF-16 units`);
      }
    }
    if (input.portable !== undefined && input.portable !== 'content' && input.portable !== 'cache') {
      throw new TypeError('Record scope portable must be "content" or "cache"');
    }
    return Object.freeze({
      owner: input.owner,
      collection: input.collection,
      storagePrefix: input.storagePrefix,
      ...(input.portable ? { portable: input.portable } : {}),
    });
  }

  function validateRelativeRecordKey(value: string): string {
    if (typeof value !== 'string' || value.includes('\0') || value.length > 2048) {
      throw new TypeError('Invalid relative record key');
    }
    return value;
  }

  function buildWorkerHost(): Omit<WorkaExtensionHost, 'registered'> {
    const declaredPortableScopes = new Set<string>();
    const records = (input: RecordCollectionScope): RecordCollection => {
      const scope = validateRecordScope(input);
      if (scope.portable === 'content') {
        const key = `${scope.owner}:${scope.collection}:${scope.storagePrefix}`;
        if (!declaredPortableScopes.has(key)) {
          declaredPortableScopes.add(key);
          void trackInit(callHost('host.records.declare', { scope }).catch(() => { declaredPortableScopes.delete(key); }));
        }
      }
      const collection: RecordCollection = Object.freeze({
        scope,
        read: <T = unknown>(key: string) =>
          callHost<RecordSnapshot<T> | undefined>('host.records.call', { scope, op: 'read', args: [validateRelativeRecordKey(key)] }),
        write: <T = unknown>(key: string, value: T, options?: RecordWriteOptions) =>
          callHost<RecordSnapshot<T>>('host.records.call', {
            scope,
            op: 'write',
            args: options === undefined ? [validateRelativeRecordKey(key), value] : [validateRelativeRecordKey(key), value, options],
          }),
        async update<T = unknown>(
          key: string,
          updater: (value: T | undefined, current: RecordSnapshot<T> | undefined) => T | Promise<T>,
          options?: RecordWriteOptions,
        ): Promise<RecordSnapshot<T>> {
          const validKey = validateRelativeRecordKey(key);
          for (let attempt = 0; attempt < 8; attempt++) {
            const current = await collection.read<T>(validKey);
            if (options?.expectedRevision !== undefined && (current?.revision ?? null) !== options.expectedRevision) {
              throw new RevisionConflictError('records', scope.storagePrefix + validKey, options.expectedRevision, current);
            }
            const next = await updater(current ? structuredClone(current.value) : undefined, current ? structuredClone(current) : undefined);
            try {
              return await collection.write<T>(validKey, next, { ...options, expectedRevision: current?.revision ?? null });
            } catch (error) {
              if (error instanceof RevisionConflictError && options?.expectedRevision === undefined && attempt < 7) continue;
              throw error;
            }
          }
          throw new RevisionConflictError('records', scope.storagePrefix + validKey, undefined, undefined);
        },
        delete: (key: string, options?: RecordWriteOptions) =>
          callHost<boolean>('host.records.call', {
            scope,
            op: 'delete',
            args: options === undefined ? [validateRelativeRecordKey(key)] : [validateRelativeRecordKey(key), options],
          }),
        page: <T = unknown>(query?: RecordCollectionQuery) =>
          callHost<{ readonly rows: readonly RecordSnapshot<T>[]; readonly nextCursor?: string }>('host.records.call', {
            scope,
            op: 'page',
            args: query === undefined ? [] : [query],
          }),
        stats: (query?: RecordCollectionQuery) =>
          callHost<RecordStorageStats>('host.records.call', {
            scope,
            op: 'stats',
            args: query === undefined ? [] : [query],
          }),
        subscribe(callback: (change: { key: string; revision: string }) => void | Promise<void>) {
          const subId = randomUUID();
          recordSubscriptions.set(subId, callback);
          void trackInit(peer.request('host.records.subscribe', { subId, scope }).catch(() => { recordSubscriptions.delete(subId); }));
          return () => {
            if (!recordSubscriptions.delete(subId)) return;
            void peer.request('host.records.unsubscribe', { subId }).catch(() => {});
          };
        },
      });
      return collection;
    };
    const unsupportedPort = () => { throw new Error('Isolated external providers cannot install kernel notePorts hooks'); };
    return Object.freeze({
      dataRoot,
      wechatRuntime: Object.freeze({
        install: (input: { runtimeDirectory: string; keyConfig: string; archive?: string; url?: string; signal?: AbortSignal }) =>
          callHost<void>('host.wechat.call', { op: 'install', args: [{ runtimeDirectory: input.runtimeDirectory, keyConfig: input.keyConfig, archive: input.archive, url: input.url, signal: input.signal }] }),
        inspectProcesses: (signal?: AbortSignal) => callHost<any>('host.wechat.call', { op: 'inspectProcesses', args: [signal] }),
        bootstrapHome: wechatBootstrapHome || resolve(dataRoot, 'providers/worka-wechat/.wxkey-bootstrap'),
        bootstrap: () => Promise.reject(new Error('Interactive WeChat key bootstrap runs only through the host WeChat provider')),
      }),
      credentials: Object.freeze({
        describe: (ref: string) => callHost<{ configured: boolean }>('host.credentials.call', { op: 'describe', ref }),
        resolve: (ref: string) => callHost<string>('host.credentials.call', { op: 'resolve', ref }),
      }),
      notePorts: Object.freeze({
        tasks: Object.freeze({ register: unsupportedPort }),
        discovery: Object.freeze({ register: unsupportedPort }),
        sessionLifecycle: Object.freeze({ subscribe: unsupportedPort }),
        proposals: Object.freeze({ registerReader: unsupportedPort, subscribeProjection: unsupportedPort }),
        preview: Object.freeze({ register: unsupportedPort }),
        memoryReader: Object.freeze({ register: unsupportedPort }),
        initialState: Object.freeze({ register: unsupportedPort }),
      }) as any,
      skillRecipes: Object.freeze({ register: unsupportedPort }) as any,
      sessions: Object.freeze({
        rename: (sessionId: string, title: string) => callHost<any>('host.sessions.call', { op: 'rename', args: [sessionId, title] }),
        ensureContext: (sessionId: string, marker: string, text: string) => callHost<boolean>('host.sessions.call', { op: 'ensureContext', args: [sessionId, marker, text] }),
      }),
      media: Object.freeze({
        register(mediaName: string, resolver: (input: Record<string, unknown>) => Promise<MediaFile>) {
          if (mediaResolvers.has(mediaName)) throw new Error(`Media provider already registered: ${mediaName}`);
          mediaResolvers.set(mediaName, resolver);
          void trackInit(peer.request('host.media.register', { mediaName }).catch(() => { mediaResolvers.delete(mediaName); }));
          return () => {
            if (!mediaResolvers.delete(mediaName)) return;
            void peer.request('host.media.dispose', { mediaName }).catch(() => {});
          };
        },
        issue(mediaName: string, input: Record<string, unknown>, revision?: string): string {
          if (!mediaResolvers.has(mediaName)) throw new Error('Media provider unavailable');
          if (revision !== undefined && (typeof revision !== 'string' || !revision)) throw new Error('Invalid media revision');
          const payload = Buffer.from(JSON.stringify({ workerId, name: mediaName, input, ...(revision === undefined ? {} : { revision }) })).toString('base64url');
          if (payload.length > 8192) throw new Error('Media reference is too large');
          const signature = createHmac('sha256', mediaSecret).update(payload).digest('base64url');
          return `/workbench/media/${payload}.${signature}`;
        },
      }),
      actionReviews: Object.freeze({ register: unsupportedPort }) as any,
      components: Object.freeze({ register: unsupportedPort, memoryDocuments: () => [] }) as any,
      app: Object.freeze({
        dataRoot,
        workspaceRoot,
        dispatch: (method: string, input: Record<string, unknown>, caller?: unknown) => callHost<any>('host.app.call', { op: 'dispatch', args: [method, input, caller] }),
        note: (id: string) => callHost<any>('host.app.call', { op: 'note', args: [id] }),
        send: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'send', args }),
        infer: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'infer', args }),
        stopRun: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'stopRun', args }),
        synchronizers: Object.freeze({
          refresh: (name: string) => callHost<void>('host.app.call', { op: 'synchronizers.refresh', args: [name] }),
        }),
        records,
        core: Object.freeze(remoteCore) as any,
        skillConnections: Object.freeze({
          get: (id: string) => callHost<any>('host.app.call', { op: 'skillConnections.get', args: [id] }),
          list: (desktopId?: string) => callHost<any>('host.app.call', { op: 'skillConnections.list', args: [desktopId] }),
        }),
        skillBindings: Object.freeze({
          forNote: (noteId: string) => callHost<any>('host.app.call', { op: 'skillBindings.forNote', args: [noteId] }),
        }),
        recordResolver: Object.freeze({
          resolve: (input: unknown) => callHost<any>('host.app.call', { op: 'recordResolver.resolve', args: [input] }),
        }),
        publishNodeEvent: (input: unknown) => callHost<any>('host.app.call', { op: 'publishNodeEvent', args: [input] }),
        requireEngine: () => ({
          invoke: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'engine.invoke', args }),
          query: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'engine.query', args }),
          save: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'engine.save', args }),
          activate: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'engine.activate', args }),
          activateOfficial: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'engine.activateOfficial', args }),
          stop: (...args: unknown[]) => callHost<any>('host.app.call', { op: 'engine.stop', args }),
        }),
      }),
      runtime: {
        isUserOrigin: (...args: unknown[]) => callHost<boolean>('host.runtime.misc', { op: 'isUserOrigin', args }),
        authorizeEffect: (...args: unknown[]) => callHost<void>('host.runtime.misc', { op: 'authorizeEffect', args }),
        decide: (...args: unknown[]) => callHost<any>('host.runtime.misc', { op: 'decide', args }),
        store: {
          readIfRevision: (ref: unknown, known: string, options?: unknown) => callHost<any>('host.runtime.store', { op: 'readIfRevision', args: [ref, known, options] }),
          read: (ref: unknown, options?: unknown) => callHost<any>('host.runtime.store', { op: 'read', args: [ref, options] }),
          readMany: (refs: unknown, options?: unknown) => callHost<any>('host.runtime.store', { op: 'readMany', args: [refs, options] }),
          update: (ref: unknown, value: unknown, options?: unknown) => callHost<any>('host.runtime.store', { op: 'update', args: [ref, value, options] }),
          mutate: (ref: unknown, ops: unknown, options?: unknown) => callHost<any>('host.runtime.store', { op: 'mutate', args: [ref, ops, options] }),
          subscribe: (ref: string, listener: (snapshot: any) => void) => remoteCore.subscribe('states', event => {
            for (const change of event.changes) {
              if (change.key === ref && change.current) listener(change.current);
            }
          }),
        },
        db: {
          read: (...args: unknown[]) => callHost<any>('host.runtime.db', { op: 'read', args }),
          write: (...args: unknown[]) => callHost<any>('host.runtime.db', { op: 'write', args }),
          delete: (...args: unknown[]) => callHost<any>('host.runtime.db', { op: 'delete', args }),
          list: (...args: unknown[]) => callHost<any>('host.runtime.db', { op: 'list', args }),
          stats: (...args: unknown[]) => callHost<any>('host.runtime.db', { op: 'stats', args }),
        },
        resources: {
          read: (request: unknown, options?: { access?: unknown; revalidate?: boolean; signal?: AbortSignal }) => callHost<any>('host.runtime.resources', {
            op: 'read',
            args: [request, options],
          }),
          readPublished: (request: unknown, options: { access: unknown; signal?: AbortSignal }) => callHost<any>('host.runtime.resources', {
            op: 'readPublished',
            args: [request, options],
          }),
          hold: async (request: unknown, options?: { access?: unknown; signal?: AbortSignal }) => {
            const { holdId } = await callHost<{ holdId: string }>('host.runtime.resources', {
              op: 'hold',
              args: [request, options],
            });
            let released = false;
            return () => {
              if (released) return;
              released = true;
              void peer.request('host.runtime.resources', { op: 'releaseHold', args: [holdId] }).catch(() => {});
            };
          },
        },
        schedules: {
          upsert: (key: string, spec: unknown, options?: unknown) => callHost<any>('host.runtime.schedules', { op: 'upsert', args: [key, spec, options] }),
          get: (key: string, options?: unknown) => callHost<any>('host.runtime.schedules', { op: 'get', args: [key, options] }),
          list: (options?: unknown) => callHost<any>('host.runtime.schedules', { op: 'list', args: [options] }),
          pause: (key: string, options?: unknown) => callHost<any>('host.runtime.schedules', { op: 'pause', args: [key, options] }),
          resume: (key: string, options?: unknown) => callHost<any>('host.runtime.schedules', { op: 'resume', args: [key, options] }),
          retry: (key: string, options?: unknown) => callHost<any>('host.runtime.schedules', { op: 'retry', args: [key, options] }),
          remove: (key: string, options?: unknown) => callHost<any>('host.runtime.schedules', { op: 'remove', args: [key, options] }),
        },
        notes: {
          query: (...args: unknown[]) => callHost<any>('host.runtime.notes', { op: 'query', args }),
          call: (...args: unknown[]) => callHost<any>('host.runtime.notes', { op: 'call', args }),
          lookup: (...args: unknown[]) => callHost<any>('host.runtime.notes', { op: 'lookup', args }),
          read: (...args: unknown[]) => callHost<any>('host.runtime.notes', { op: 'read', args }),
          create: (...args: unknown[]) => callHost<any>('host.runtime.notes', { op: 'create', args }),
          archive: (...args: unknown[]) => callHost<any>('host.runtime.notes', { op: 'archive', args }),
          restore: (...args: unknown[]) => callHost<any>('host.runtime.notes', { op: 'restore', args }),
        },
        notifications: {
          send: (...args: unknown[]) => callHost<any>('host.runtime.notifications', { op: 'send', args }),
          archive: (...args: unknown[]) => callHost<any>('host.runtime.notifications', { op: 'archive', args }),
          clear: (...args: unknown[]) => callHost<any>('host.runtime.notifications', { op: 'clear', args }),
          upsert: (...args: unknown[]) => callHost<any>('host.runtime.notifications', { op: 'upsert', args }),
          markRead: (...args: unknown[]) => callHost<any>('host.runtime.notifications', { op: 'markRead', args }),
          resolve: (...args: unknown[]) => callHost<any>('host.runtime.notifications', { op: 'resolve', args }),
          list: (...args: unknown[]) => callHost<any>('host.runtime.notifications', { op: 'list', args }),
        },
        agent: {
          guidance: (...args: unknown[]) => callHost<any>('host.runtime.agent', { op: 'guidance', args }),
          infer: (...args: unknown[]) => callHost<any>('host.runtime.agent', { op: 'infer', args }),
          prepare: (...args: unknown[]) => callHost<any>('host.runtime.agent', { op: 'prepare', args }),
          run: (...args: unknown[]) => callHost<any>('host.runtime.agent', { op: 'run', args }),
          followup: (...args: unknown[]) => callHost<any>('host.runtime.agent', { op: 'followup', args }),
          result: (...args: unknown[]) => callHost<any>('host.runtime.agent', { op: 'result', args }),
          stop: (...args: unknown[]) => callHost<any>('host.runtime.agent', { op: 'stop', args }),
        },
        previews: {
          command: (...args: unknown[]) => callHost<any>('host.runtime.previews', { op: 'command', args }),
          start: (...args: unknown[]) => callHost<any>('host.runtime.previews', { op: 'start', args }),
          get: (...args: unknown[]) => callHost<any>('host.runtime.previews', { op: 'get', args }),
          list: (...args: unknown[]) => callHost<any>('host.runtime.previews', { op: 'list', args }),
          stop: (...args: unknown[]) => callHost<any>('host.runtime.previews', { op: 'stop', args }),
          remove: (...args: unknown[]) => callHost<any>('host.runtime.previews', { op: 'remove', args }),
        },
        extensions: {
          request: (extension: string, method: string, input: unknown, options?: { access?: unknown; connection?: string; signal?: AbortSignal }) =>
            callHost<any>('host.runtime.extensions', { extension, method, input, options }),
        },
        events: {
          publish: (name: string, payload: unknown, options: unknown) =>
            callHost<any>('host.runtime.events', { name, payload, options }),
        },
        subprocess: {
          spawn: async (spec: ManagedProcessSpec) => {
            const proc = await spawnLocalSubprocess(spec, workspaceRoot || dataRoot);
            localProcesses.add(proc);
            void proc.wait().finally(() => { localProcesses.delete(proc); });
            return proc;
          },
        },
      } as any,
      register: async (name: string, provider: Extension) => {
        if (providers.has(name)) throw new Error(`扩展名称无效或已注册：${name}`);
        const descriptor = serializeProvider(provider);
        providers.set(name, provider);
        try {
          await callHost('host.extension.register', { name, descriptor });
        } catch (error) {
          providers.delete(name);
          throw error;
        }
        let disposed: Promise<void> | undefined;
        return () => disposed ??= (async () => {
          providers.delete(name);
          await callHost('host.extension.dispose', { name });
        })();
      },
    });
  }

  const withCallSignal = async <T>(callId: string | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    if (callId) activeCalls.set(callId, controller);
    try {
      return await fn(controller.signal);
    } finally {
      if (callId) activeCalls.delete(callId);
    }
  };

  peer.setRequestHandler(async (method, params) => {
    const args = (params ?? {}) as Record<string, any>;
    switch (method) {
      case 'core.event': {
        const callback = coreSubscriptions.get(String(args.subId));
        if (callback) await callback(args.event as SubscriptionEvent);
        return;
      }
      case 'records.event': {
        const callback = recordSubscriptions.get(String(args.subId));
        if (callback) await callback(args.change as { key: string; revision: string });
        return;
      }
      case 'cordis.event': {
        const eventName = String(args.eventName);
        if (eventName === 'agent/status') {
          const agent = args.payload?.agent as { id?: string; status?: string } | undefined;
          if (agent?.id) {
            if (agent.status === 'running') runningAgentIds.add(String(agent.id));
            else runningAgentIds.delete(String(agent.id));
          }
          const set = cordisListeners.get(eventName);
          if (set) for (const cb of [...set]) await cb({ agent: { id: String(agent?.id ?? ''), status: agent?.status ?? 'idle' } });
          return;
        }
        if (eventName === 'session/event') {
          const session = args.payload?.session as { id: string } | undefined;
          const event = args.payload?.event as { type: string; data?: unknown } | undefined;
          if (session?.id && event?.type === 'turn/start') runningAgentIds.add(String(session.id));
          else if (session?.id && event?.type === 'turn/end') runningAgentIds.delete(String(session.id));
          const set = cordisListeners.get(eventName);
          if (set && session && event) for (const cb of [...set]) await cb(session, event);
          return;
        }
        return;
      }
      case 'call.abort': {
        const controller = activeCalls.get(String(args.callId));
        controller?.abort(new Error(typeof args.reason === 'string' ? args.reason : 'Aborted'));
        return;
      }
      case 'provider.init': {
        dataRoot = String(args.dataRoot);
        workspaceRoot = String(args.workspaceRoot ?? args.dataRoot);
        wechatBootstrapHome = typeof args.wechatBootstrapHome === 'string' ? args.wechatBootstrapHome : '';
        workerId = String(args.workerId);
        mediaSecret = Buffer.from(String(args.mediaSecret), 'base64url');
        runningAgentIds.clear();
        for (const id of Array.isArray(args.runningAgentIds) ? args.runningAgentIds : []) {
          if (typeof id === 'string' && id) runningAgentIds.add(id);
        }
        const host = buildWorkerHost();
        const mod = await import(pathToFileURL(modulePath).href) as { apply?: (ctx: any, config?: unknown) => unknown };
        if (typeof mod.apply !== 'function') throw new Error(`Provider entry has no apply() export: ${modulePath}`);
        const ctx = {
          worka: host,
          logger: {
            info: (...items: unknown[]) => console.error('[provider]', ...items),
            warn: (...items: unknown[]) => console.error('[provider:warn]', ...items),
            error: (...items: unknown[]) => console.error('[provider:error]', ...items),
          },
          skills: Object.freeze({
            register(spec: Record<string, unknown>) {
              const skillId = randomUUID();
              void trackInit(callHost('host.skills.register', { skillId, spec }));
              let disposed = false;
              return () => {
                if (disposed) return;
                disposed = true;
                void peer.request('host.skills.dispose', { skillId }).catch(() => {});
              };
            },
          }),
          agents: Object.freeze({
            get: (id: string) => ({
              id: String(id),
              status: runningAgentIds.has(String(id)) ? ('running' as const) : ('idle' as const),
            }),
            list: () => [...runningAgentIds].map(id => ({ id, status: 'running' as const })),
          }),
          on(eventName: string, listener: (...eventArgs: any[]) => unknown) {
            let set = cordisListeners.get(eventName);
            if (!set) cordisListeners.set(eventName, set = new Set());
            set.add(listener);
            if (!subscribedCordisEvents.has(eventName) && (eventName === 'agent/status' || eventName === 'session/event')) {
              subscribedCordisEvents.add(eventName);
              void trackInit(callHost('host.cordis.subscribe', { eventName }));
            }
            return () => {
              set!.delete(listener);
              if (!set!.size) cordisListeners.delete(eventName);
            };
          },
          effect(factory: () => (() => unknown | Promise<unknown>) | void) {
            const dispose = factory();
            if (typeof dispose === 'function') effectDisposers.push(dispose);
          },
        };
        const tasks: Promise<unknown>[] = [];
        pendingInitTasks = tasks;
        try {
          const effectiveConfig = await resolveSymlinkedPluginDataHome(modulePath, dataRoot, args.config, args.capabilities);
          await mod.apply(ctx, effectiveConfig);
          if (tasks.length) await Promise.all(tasks);
        } finally {
          pendingInitTasks = undefined;
        }
        return;
      }
      case 'provider.shutdown': {
        const errors = await shutdownProviders();
        if (errors.length) throw new Error(errors.map(err => err instanceof Error ? err.message : String(err)).join('; '));
        return { closed: true };
      }
      case 'extension.invoke': {
        const provider = providers.get(String(args.name));
        if (!provider) throw new Error(`扩展已卸载：${args.name}`);
        return withCallSignal(args.callId, signal => provider.invoke(String(args.method), args.input ?? {}, args.caller, signal));
      }
      case 'extension.initialize': {
        const provider = providers.get(String(args.name));
        const init: ProviderInitializer | undefined = provider?.initializers?.[String(args.resource)];
        if (!init) throw new Error(`Provider has no automatic initializer for ${args.name}.${args.resource}`);
        return withCallSignal(args.callId, signal => init(args.input ?? {}, args.caller, signal));
      }
      case 'extension.exportContent': {
        const provider = providers.get(String(args.name));
        if (!provider?.exportContent) return undefined;
        return withCallSignal(args.callId, signal => provider.exportContent!(args.input, signal));
      }
      case 'extension.importContent': {
        const provider = providers.get(String(args.name));
        if (!provider?.importContent) return { imported: false };
        await withCallSignal(args.callId, signal => provider.importContent!(args.input, signal));
        return { imported: true };
      }
      case 'extension.beginClose': {
        await providers.get(String(args.name))?.beginClose?.();
        return { ok: true };
      }
      case 'extension.close': {
        const provider = providers.get(String(args.name));
        providers.delete(String(args.name));
        await provider?.close();
        return { ok: true };
      }
      case 'resource.load': {
        const def: ResourceDefinition | undefined = providers.get(String(args.name))?.resources?.[String(args.key)];
        if (!def) throw new Error(`Unknown resource: extension.${args.name}.${args.key}`);
        const callId = String(args.callId);
        const value = await withCallSignal(args.callId, signal => hostQueryCallContext.run(callId, () => def.load(args.input, makeResourceContext(callId, args.scope, signal))));
        if (def.poll && typeof def.poll.intervalMs === 'function') {
          try {
            const nextInterval = Number(def.poll.intervalMs(args.input, value));
            if (Number.isFinite(nextInterval) && nextInterval >= 100) {
              peer.notify('resource.pollInterval', {
                name: String(args.name),
                key: String(args.key),
                inputKey: canonical((args.input ?? null) as ResourceValue),
                intervalMs: Math.max(100, nextInterval),
              });
            }
          } catch {}
        }
        return value;
      }
      case 'resource.query.load': {
        const def: ResourceDefinition | undefined = providers.get(String(args.name))?.resources?.[String(args.key)];
        if (!def?.query) throw new Error(`Resource has no local query projection: extension.${args.name}.${args.key}`);
        const callId = String(args.callId);
        return withCallSignal(args.callId, signal => hostQueryCallContext.run(callId, () => def.query!.load(args.input, makeResourceContext(callId, args.scope, signal))));
      }
      case 'resource.refresh': {
        const def: ResourceDefinition | undefined = providers.get(String(args.name))?.resources?.[String(args.key)];
        if (!def?.refresh) return null;
        return withCallSignal(args.callId, async signal => {
          const ctx = makeResourceContext(String(args.callId), args.scope, signal);
          await def.refresh!(args.input, { signal, scope: ctx.scope, note: ctx.note });
          return null;
        });
      }
      case 'resource.subscribe': {
        const def: ResourceDefinition | undefined = providers.get(String(args.name))?.resources?.[String(args.key)];
        const subscribe = args.local ? def?.query?.subscribe : def?.subscribe;
        if (!subscribe) return { attached: false };
        const subId = String(args.subId);
        const controller = new AbortController();
        const ctx = makeResourceContext(subId, args.scope, controller.signal);
        const disposer = await subscribe(
          args.input,
          error => peer.notify('resource.invalidate', { subId, ...(error !== undefined ? { error: error instanceof Error ? error.message : String(error) } : {}) }),
          { signal: controller.signal, scope: ctx.scope, note: ctx.note },
        );
        subscriptions.set(subId, async () => {
          controller.abort();
          await disposer();
        });
        return { attached: true };
      }
      case 'resource.unsubscribe': {
        const subId = String(args.subId);
        const dispose = subscriptions.get(subId);
        subscriptions.delete(subId);
        await dispose?.();
        return { closed: true };
      }
      case 'command.run': {
        const cmd: CommandDefinition | undefined = providers.get(String(args.name))?.commands?.[String(args.key)];
        if (!cmd) throw new Error(`Unknown command: extension.${args.name}.${args.key}`);
        return withCallSignal(args.callId, signal => cmd.run(args.input, {
          executionId: String(args.executionId),
          requestId: args.requestId,
          noteId: args.noteId,
          componentId: args.componentId,
          caller: args.caller,
          signal,
          progress: value => callHost<void>('host.command.progress', { callId: args.callId, value }),
        }));
      }
      case 'command.reconcile': {
        const cmd: CommandDefinition | undefined = providers.get(String(args.name))?.commands?.[String(args.key)];
        if (!cmd?.reconcile) return undefined;
        return withCallSignal(args.callId, signal => cmd.reconcile!(args.input, {
          executionId: String(args.executionId),
          requestId: args.requestId,
          noteId: args.noteId,
          componentId: args.componentId,
          caller: args.caller,
          signal,
        }));
      }
      case 'command.idempotent': {
        const cmd: CommandDefinition | undefined = providers.get(String(args.name))?.commands?.[String(args.key)];
        if (typeof cmd?.idempotent === 'function') return Boolean(await cmd.idempotent(args.input, { noteId: args.noteId, componentId: args.componentId }));
        return Boolean(cmd?.idempotent);
      }
      case 'synchronizer.active': {
        const sync = providers.get(String(args.name))?.synchronizers?.[String(args.key)];
        const callId = String(args.callId);
        return sync ? hostQueryCallContext.run(callId, async () => Boolean(await sync.active())) : false;
      }
      case 'synchronizer.run': {
        const sync = providers.get(String(args.name))?.synchronizers?.[String(args.key)];
        if (!sync) return null;
        return withCallSignal(args.callId, async signal => {
          await sync.run(signal);
          return null;
        });
      }
      case 'media.resolve': {
        const resolver = mediaResolvers.get(String(args.mediaName));
        if (!resolver) throw new Error(`Media provider unavailable: ${args.mediaName}`);
        const file = await resolver((args.input ?? {}) as Record<string, unknown>);
        if (file.path && !insideDir(dataRoot, file.path)) {
          const staged = await stageMediaFileLocal(file.path, resolve(dataRoot, 'media-cache'));
          return { ...file, path: staged.path };
        }
        return file;
      }
      default:
        throw new Error(`Unknown provider worker method: ${method}`);
    }
  });
  return { shutdown };
}

async function readDeclaredCapabilities(modulePath: string, provided: unknown): Promise<string[]> {
  if (Array.isArray(provided)) {
    const valid = provided.filter((c): c is string => typeof c === 'string' && /^[a-z][a-z0-9-]*$/.test(c));
    if (valid.length) return valid;
  }
  const baseDir = dirname(modulePath);
  for (const dir of [baseDir, dirname(baseDir)]) {
    for (const file of ['worka-extension.json', 'worka.json']) {
      try {
        const parsed = JSON.parse(await readFile(resolve(dir, file), 'utf8'));
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.capabilities)) {
          const caps = parsed.capabilities.filter((c: unknown): c is string => typeof c === 'string' && /^[a-z][a-z0-9-]*$/.test(c));
          if (caps.length) return caps;
        }
      } catch {}
    }
  }
  return [];
}

/**
 * When `<dataRoot>/plugins/<capability>` is an explicit user directory symlink (e.g. pointing
 * to `~/.local/share/<capability>`) and no `dataHome` was configured, pass the resolved target
 * directory as `dataHome` so packaged providers that guard `lstat(home).isSymbolicLink()` still
 * export and import content cleanly without altering their verified package bytes.
 */
async function resolveSymlinkedPluginDataHome(
  modulePath: string,
  root: string,
  config: unknown,
  providedCapabilities?: unknown,
): Promise<unknown> {
  if (!root) return config;
  const cfgObj = config !== null && typeof config === 'object' && !Array.isArray(config)
    ? config as Record<string, unknown>
    : undefined;
  if (cfgObj && cfgObj.dataHome !== undefined) return config;
  const caps = await readDeclaredCapabilities(modulePath, providedCapabilities);
  if (caps.length !== 1) return config;
  const candidate = resolve(root, 'plugins', caps[0]!);
  const linkInfo = await lstat(candidate).catch(() => undefined);
  if (!linkInfo?.isSymbolicLink()) return config;
  const targetInfo = await stat(candidate).catch(() => undefined);
  if (!targetInfo?.isDirectory()) return config;
  const resolvedHome = await realpath(candidate);
  return { ...(cfgObj ?? {}), dataHome: resolvedHome };
}

export async function runProviderWorkerFromArgv() {
  const modeOrModule = process.argv[2];
  if (!modeOrModule) throw new Error('provider worker requires --fs or a module path');
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  const stdin = process.stdin as unknown as ProcessReadable;
  const stdout: ProcessWritable = {
    write: chunk => new Promise<void>((resolveWrite, rejectWrite) => {
      rawStdoutWrite(chunk, error => error ? rejectWrite(error) : resolveWrite());
    }),
    end: () => {},
  };
  if (modeOrModule === '--fs') {
    const worker = runExternalFsWorker(stdin, stdout);
    bindStdioWorkerProcess(stdin, () => worker.shutdown());
    return;
  }
  const worker = await runProviderModuleWorker(modeOrModule, stdin, stdout);
  bindStdioWorkerProcess(stdin, () => worker.shutdown());
}
