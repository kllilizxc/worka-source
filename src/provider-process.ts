import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OperationRejectedError } from '@dsh-workbench/runtime/internal';
import type { RecordCollectionScope } from './core/record-collection';
import type { CoreStore } from './core/store';
import { RevisionConflictError } from './core/store-errors';
import { withExtensionRegistrationOwner, type Extension } from './extensions';
import type { WorkaExtensionHost } from './host';
import type { MediaCapabilities, MediaFile, MediaWorkerIssuer } from './media-capabilities';
import type { CommandDefinition } from './resources/commands';
import { canonical, type ResourceContext, type ResourceDefinition, type ResourceRequest, type ResourceValue } from './resources/types';
import { isInsideDirectory } from './external-fs';
import { spawnIsolatedWorkerProcess, type IsolatedChildProcess } from './runtime/process-tree';
import { decodeWorkerRpcPayload, type SerializedProviderDescriptor } from './runtime/provider-worker';
import { RpcError, RpcPeer, createLineRpcTransport } from './runtime/rpc';
import type { ProcessReadable, ProcessWritable } from './runtime/types';
import { CloudControlError } from './cloud-control';

export interface ProviderProcessBudgets {
  readonly startupTimeoutMs?: number;
  readonly readTimeoutMs?: number;
  readonly invokeTimeoutMs?: number;
  readonly drainTimeoutMs?: number;
}

export interface IsolatedPluginCordisBridge {
  runningAgentIds(): readonly string[];
  onAgentStatus(listener: (agent: { id: string; status: string }) => void): () => void;
  onSessionTurnEvent(listener: (session: { id: string }, event: { type: string; data?: unknown }) => void): () => void;
}

export interface IsolatedPluginSkillsBridge {
  register(spec: any): () => void;
}

export interface IsolatedPluginMountSpec {
  readonly id: string;
  readonly packageName: string;
  readonly directory: string;
  readonly filename: string;
  readonly capabilities: readonly string[];
  readonly config?: unknown;
}

export interface IsolatedPluginHandle {
  readonly id: string;
  readonly packageName: string;
  readonly directory: string;
  readonly filename: string;
  readonly owner: object;
  close(): Promise<void>;
}

export interface IsolatedPluginRunner {
  readonly active?: ReadonlyMap<string, IsolatedPluginHandle>;
  mount(spec: IsolatedPluginMountSpec): Promise<IsolatedPluginHandle>;
  pause?(): void;
  resume?(): void;
  isIdle?(): boolean;
  close(): Promise<void>;
}

interface LiveWorker {
  readonly child: IsolatedChildProcess;
  readonly peer: RpcPeer;
  readonly mediaIssuer?: MediaWorkerIssuer;
}

function unwrapProviderError(error: unknown): never {
  if (error instanceof RpcError && error.code === 'WORKA_OPERATION_REJECTED') {
    throw new OperationRejectedError(error.message);
  }
  throw error;
}

const READONLY_HOST_RECORDS_OPS = new Set(['read', 'page', 'stats']);
const READONLY_HOST_CORE_OPS = new Set([
  'readRecord', 'readProjected', 'queryRecords', 'statRecords',
  'getLayout', 'notesForState', 'getSession', 'desktopRunnable',
  'getNote', 'listNotes', 'getExecution', 'listSchedules',
  'listNotificationProjected', 'listNotifications', 'getNotification',
]);
const READONLY_HOST_STORE_OPS = new Set(['read', 'readIfRevision', 'readMany']);
const READONLY_HOST_DB_OPS = new Set(['read', 'list', 'stats']);

function isReadOnlyHostLookup(method: string, params: unknown): boolean {
  const op = String((params as Record<string, unknown> | undefined)?.op ?? '');
  if (method === 'host.records.call') return READONLY_HOST_RECORDS_OPS.has(op);
  if (method === 'host.core.call') return READONLY_HOST_CORE_OPS.has(op);
  if (method === 'host.runtime.store') return READONLY_HOST_STORE_OPS.has(op);
  if (method === 'host.runtime.db') return READONLY_HOST_DB_OPS.has(op);
  return false;
}

export class ProviderProcess implements IsolatedPluginHandle {
  readonly owner = {};
  readonly id: string;
  readonly packageName: string;
  readonly directory: string;
  readonly filename: string;

  private worker?: LiveWorker;
  private initializingWorker?: LiveWorker;
  private spawning?: Promise<LiveWorker>;
  private closing?: Promise<void>;
  private closed = false;
  private activeCommands = 0;

  private readonly hostExtensionDisposers = new Map<string, () => Promise<void>>();
  private readonly hostMediaDisposers = new Map<string, () => void>();
  private readonly hostSkillDisposers = new Map<string, () => void>();
  private readonly hostSkillIdsByName = new Map<string, string>();
  private readonly recordUnsubscribers = new Map<string, () => void>();
  private readonly cordisUnsubscribers = new Map<string, () => void>();
  private readonly coreUnsubscribers = new Map<string, () => void>();
  private readonly resourceHolds = new Map<string, () => void>();
  private readonly resourceContexts = new Map<string, Pick<ResourceContext, 'read' | 'note'>>();
  private readonly ambientReadScopes = new Map<string, AsyncResource>();
  private readonly commandProgress = new Map<string, (value: ResourceValue) => Promise<void>>();
  private readonly resourceInvalidators = new Map<string, (error?: Error) => void>();
  private readonly dynamicPollIntervals = new Map<string, number>();
  private readonly workerToHostCalls = new Map<string, AbortController>();
  private readonly remoteSubscriptions = new Map<string, {
    name: string;
    key: string;
    input: ResourceValue;
    scope: unknown;
    local: boolean;
    invalidate: (error?: Error) => void;
  }>();

  private readonly startupTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly invokeTimeoutMs: number;
  private readonly drainTimeoutMs: number;

  constructor(
    private readonly spec: IsolatedPluginMountSpec,
    private readonly deps: {
      readonly host: WorkaExtensionHost;
      readonly core?: Pick<CoreStore, 'queryRecords' | 'statRecords'>;
      readonly media?: MediaCapabilities;
      readonly skills?: IsolatedPluginSkillsBridge;
      readonly cordis?: IsolatedPluginCordisBridge;
      readonly packageRoot?: string;
      readonly budgets?: ProviderProcessBudgets;
    },
  ) {
    this.id = spec.id;
    this.packageName = spec.packageName;
    this.directory = spec.directory;
    this.filename = spec.filename;
    this.startupTimeoutMs = deps.budgets?.startupTimeoutMs ?? 30_000;
    this.readTimeoutMs = deps.budgets?.readTimeoutMs ?? 120_000;
    this.invokeTimeoutMs = deps.budgets?.invokeTimeoutMs ?? 180_000;
    this.drainTimeoutMs = deps.budgets?.drainTimeoutMs ?? 5_000;
  }

  private clearWorkerSubscriptions() {
    for (const controller of this.workerToHostCalls.values()) {
      try { controller.abort(new Error(`Provider worker exited: ${this.packageName}`)); } catch {}
    }
    this.workerToHostCalls.clear();
    for (const unsub of this.coreUnsubscribers.values()) { try { unsub(); } catch {} }
    this.coreUnsubscribers.clear();
    for (const unsub of this.recordUnsubscribers.values()) { try { unsub(); } catch {} }
    this.recordUnsubscribers.clear();
    for (const unsub of this.cordisUnsubscribers.values()) { try { unsub(); } catch {} }
    this.cordisUnsubscribers.clear();
    for (const dispose of this.hostSkillDisposers.values()) { try { dispose(); } catch {} }
    this.hostSkillDisposers.clear();
    this.hostSkillIdsByName.clear();
    for (const release of this.resourceHolds.values()) { try { release(); } catch {} }
    this.resourceHolds.clear();
  }

  async start(): Promise<void> {
    try {
      await this.ensureWorker(true);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async ensureWorker(initial = false): Promise<LiveWorker> {
    if (this.closed) throw new Error(`Provider process is closed: ${this.packageName}`);
    if (this.worker) return this.worker;
    if (this.spawning) return this.spawning;
    const task = this.spawnAndInit(initial).finally(() => {
      if (this.spawning === task) this.spawning = undefined;
    });
    this.spawning = task;
    return task;
  }

  private async spawnAndInit(initial: boolean): Promise<LiveWorker> {
    const child = spawnIsolatedWorkerProcess([this.filename], {
      cwd: this.directory,
      packageRoot: this.deps.packageRoot,
    });
    // Always drain stderr so worker diagnostics never fill the OS pipe buffer and block writes.
    child.stderr.resume?.();
    const peer = new RpcPeer(createLineRpcTransport(
      child.stdout as unknown as ProcessReadable,
      child.stdin as unknown as ProcessWritable,
    ));
    const mediaIssuer = this.deps.media?.createWorkerIssuer();
    const live: LiveWorker = { child, peer, mediaIssuer };
    peer.setRequestHandler((method, params) => this.handleWorkerMessage(live, initial, method, params));
    void child.exited.then(() => {
      if (this.worker === live) this.worker = undefined;
      if (this.initializingWorker === live) this.initializingWorker = undefined;
      mediaIssuer?.revoke();
      void child.killTree().catch(() => {});
      void peer.close(new Error(`Provider worker exited: ${this.packageName}`)).catch(() => {});
      this.clearWorkerSubscriptions();
      if (!this.closed) {
        for (const sub of this.remoteSubscriptions.values()) {
          try { sub.invalidate(new Error(`Provider worker restarted: ${this.packageName}`)); } catch {}
        }
      }
    });
    this.initializingWorker = live;
    try {
      await peer.request('provider.init', {
        dataRoot: this.deps.host.dataRoot,
        workspaceRoot: this.deps.host.app.workspaceRoot,
        wechatBootstrapHome: this.deps.host.wechatRuntime.bootstrapHome,
        config: this.spec.config,
        capabilities: this.spec.capabilities,
        workerId: mediaIssuer?.workerId ?? randomUUID(),
        mediaSecret: mediaIssuer?.secret ?? Buffer.alloc(32).toString('base64url'),
        runningAgentIds: this.deps.cordis?.runningAgentIds() ?? [],
      }, { timeoutMs: this.startupTimeoutMs });
      this.worker = live;
      // Reattach active subscriptions after an automatic crash/timeout respawn.
      if (!initial && this.remoteSubscriptions.size > 0) {
        for (const [subId, sub] of this.remoteSubscriptions) {
          void peer.request('resource.subscribe', { subId, name: sub.name, key: sub.key, input: sub.input, scope: sub.scope, local: sub.local }, { timeoutMs: this.readTimeoutMs })
            .then(() => sub.invalidate())
            .catch(() => {});
        }
      }
      return live;
    } catch (error) {
      mediaIssuer?.revoke();
      this.clearWorkerSubscriptions();
      await Promise.allSettled([peer.close(error), child.killTree()]);
      throw error;
    } finally {
      if (this.initializingWorker === live) this.initializingWorker = undefined;
    }
  }

  private async evictHungWorker(target: LiveWorker, reason: Error): Promise<void> {
    if (this.activeCommands > 0) return;
    if (this.worker === target) this.worker = undefined;
    if (this.initializingWorker === target) this.initializingWorker = undefined;
    target.mediaIssuer?.revoke();
    await Promise.allSettled([
      target.peer.close(reason),
      target.child.killTree(),
    ]);
  }

  private async callWorker<T>(
    method: string,
    params: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal; callId?: string },
  ): Promise<T> {
    options.signal?.throwIfAborted();
    const live = this.worker ?? this.initializingWorker ?? await this.ensureWorker(false);
    const callId = options.callId ?? randomUUID();
    const onAbort = options.signal ? () => {
      live.peer.notify('call.abort', { callId, reason: 'Caller aborted' });
    } : undefined;
    options.signal?.addEventListener('abort', onAbort!, { once: true });
    try {
      return await live.peer.request<T>(method, { ...params, callId }, {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      });
    } catch (error) {
      if (error instanceof RpcError && error.code === 'request-timeout') {
        void this.evictHungWorker(live, error);
      }
      return unwrapProviderError(error);
    } finally {
      if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort);
    }
  }

  private buildProxyExtension(name: string, descriptor: SerializedProviderDescriptor): Extension {
    const resources: Record<string, ResourceDefinition> = {};
    for (const [key, meta] of Object.entries(descriptor.resources)) {
      const makeSubscribe = (local: boolean) => async (input: ResourceValue, invalidate: (error?: unknown) => void, context: Omit<ResourceContext, 'read'>) => {
        const subId = randomUUID();
        const wrapped = (error?: Error) => invalidate(error);
        const boundNote = AsyncResource.bind(() => context.note());
        this.resourceInvalidators.set(subId, wrapped);
        this.remoteSubscriptions.set(subId, { name, key, input, scope: context.scope, local, invalidate: wrapped });
        this.resourceContexts.set(subId, { note: boundNote, read: async () => { throw new Error('Resource subscribe cannot read nested resources'); } });
        try {
          await this.callWorker('resource.subscribe', { subId, name, key, input, scope: context.scope, local }, {
            timeoutMs: this.readTimeoutMs,
            signal: context.signal,
            callId: subId,
          });
        } catch (error) {
          this.resourceInvalidators.delete(subId);
          this.remoteSubscriptions.delete(subId);
          this.resourceContexts.delete(subId);
          throw error;
        }
        return async () => {
          this.resourceInvalidators.delete(subId);
          this.remoteSubscriptions.delete(subId);
          this.resourceContexts.delete(subId);
          const active = this.worker ?? this.initializingWorker;
          if (active && !this.closed) {
            await active.peer.request('resource.unsubscribe', { subId }, { timeoutMs: 1_500 }).catch(() => {});
          }
        };
      };

      resources[key] = {
        version: meta.version,
        ...(meta.access ? { access: meta.access } : {}),
        ...(meta.cacheScope ? { cacheScope: meta.cacheScope } : {}),
        durable: meta.durable ?? true,
        ...(meta.poll ? {
          poll: {
            ...(meta.poll.maxBackoffMs !== undefined ? { maxBackoffMs: meta.poll.maxBackoffMs } : {}),
            ...(meta.poll.jitter !== undefined ? { jitter: meta.poll.jitter } : {}),
            intervalMs: meta.poll.dynamicInterval
              ? (input: ResourceValue) => {
                  const pollKey = `${name}.${key}:${canonical((input ?? null) as ResourceValue)}`;
                  return this.dynamicPollIntervals.get(pollKey) ?? meta.poll!.intervalMs;
                }
              : meta.poll.intervalMs,
          },
        } : {}),
        ...(meta.hasSubscribe ? { subscribe: makeSubscribe(false) } : {}),
        ...(meta.hasRefresh ? {
          refresh: async (input, context) => {
            const callId = randomUUID();
            const boundNote = AsyncResource.bind(() => context.note());
            this.resourceContexts.set(callId, { note: boundNote, read: async () => { throw new Error('Refresh cannot read nested resources'); } });
            try {
              await this.callWorker('resource.refresh', { name, key, input, scope: context.scope }, {
                timeoutMs: this.readTimeoutMs,
                signal: context.signal,
                callId,
              });
            } finally {
              this.resourceContexts.delete(callId);
            }
          },
        } : {}),
        load: async (input, context) => {
          const callId = randomUUID();
          const boundNote = AsyncResource.bind(() => context.note());
          const boundRead = AsyncResource.bind(<T extends ResourceValue>(req: ResourceRequest) => context.read<T>(req));
          const readScope = new AsyncResource('worka-provider-resource-load');
          this.resourceContexts.set(callId, { note: boundNote, read: boundRead });
          this.ambientReadScopes.set(callId, readScope);
          try {
            return await this.callWorker<ResourceValue>('resource.load', { name, key, input, scope: context.scope }, {
              timeoutMs: this.readTimeoutMs,
              signal: context.signal,
              callId,
            });
          } finally {
            this.resourceContexts.delete(callId);
            this.ambientReadScopes.delete(callId);
            readScope.emitDestroy();
          }
        },
        ...(meta.hasQuery ? {
          query: {
            ...(meta.hasQuerySubscribe ? { subscribe: makeSubscribe(true) } : {}),
            load: async (input, context) => {
              const callId = randomUUID();
              const boundNote = AsyncResource.bind(() => context.note());
              const boundRead = AsyncResource.bind(<T extends ResourceValue>(req: ResourceRequest) => context.read<T>(req));
              const readScope = new AsyncResource('worka-provider-resource-query');
              this.resourceContexts.set(callId, { note: boundNote, read: boundRead });
              this.ambientReadScopes.set(callId, readScope);
              try {
                return await this.callWorker<ResourceValue>('resource.query.load', { name, key, input, scope: context.scope }, {
                  timeoutMs: this.readTimeoutMs,
                  signal: context.signal,
                  callId,
                });
              } finally {
                this.resourceContexts.delete(callId);
                this.ambientReadScopes.delete(callId);
                readScope.emitDestroy();
              }
            },
          },
        } : {}),
      };
    }

    const commands: Record<string, CommandDefinition> = {};
    for (const [key, meta] of Object.entries(descriptor.commands)) {
      commands[key] = {
        ...(meta.concurrency ? { concurrency: meta.concurrency } : {}),
        ...(typeof meta.idempotent === 'boolean' ? { idempotent: meta.idempotent } : meta.idempotent === 'dynamic' ? {
          idempotent: (input, ctx) => this.callWorker<boolean>('command.idempotent', { name, key, input, noteId: ctx.noteId, componentId: ctx.componentId }, {
            timeoutMs: this.readTimeoutMs,
          }),
        } : {}),
        ...(meta.hasReconcile ? {
          reconcile: (input, ctx) => this.callWorker<any>('command.reconcile', {
            name, key, input, executionId: ctx.executionId, requestId: ctx.requestId, noteId: ctx.noteId, componentId: ctx.componentId, caller: ctx.caller,
          }, { timeoutMs: this.invokeTimeoutMs, signal: ctx.signal }),
        } : {}),
        run: async (input, ctx) => {
          const callId = randomUUID();
          this.commandProgress.set(callId, ctx.progress);
          this.activeCommands++;
          try {
            return await this.callWorker<any>('command.run', {
              name, key, input, executionId: ctx.executionId, requestId: ctx.requestId, noteId: ctx.noteId, componentId: ctx.componentId, caller: ctx.caller,
            }, { signal: ctx.signal, callId });
          } finally {
            this.activeCommands--;
            this.commandProgress.delete(callId);
          }
        },
      };
    }

    const synchronizers: NonNullable<Extension['synchronizers']> = {};
    for (const [key, meta] of Object.entries(descriptor.synchronizers)) {
      synchronizers[key] = {
        version: meta.version,
        intervalMs: meta.intervalMs,
        ...(meta.maxBackoffMs !== undefined ? { maxBackoffMs: meta.maxBackoffMs } : {}),
        ...(meta.jitter !== undefined ? { jitter: meta.jitter } : {}),
        active: async () => {
          const callId = randomUUID();
          const readScope = new AsyncResource('worka-provider-synchronizer-active');
          this.ambientReadScopes.set(callId, readScope);
          try {
            return await this.callWorker<boolean>('synchronizer.active', { name, key }, { timeoutMs: this.readTimeoutMs, callId });
          } finally {
            this.ambientReadScopes.delete(callId);
            readScope.emitDestroy();
          }
        },
        run: async signal => {
          await this.callWorker('synchronizer.run', { name, key }, { timeoutMs: this.invokeTimeoutMs, signal });
        },
      };
    }

    const initializers = Object.fromEntries(descriptor.initializers.map(resource => [
      resource,
      (input: Record<string, unknown>, caller: any, signal: AbortSignal) =>
        this.callWorker('extension.initialize', { name, resource, input, caller }, { timeoutMs: this.invokeTimeoutMs, signal }),
    ]));

    const safeTemplate = descriptor.template && isInsideDirectory(this.directory, descriptor.template)
      ? descriptor.template
      : undefined;

    return {
      ...(descriptor.externalMethods ? { externalMethods: descriptor.externalMethods } : {}),
      ...(safeTemplate ? { template: safeTemplate } : {}),
      ...(descriptor.contextLines ? { contextLines: descriptor.contextLines } : {}),
      ...(Object.keys(resources).length ? { resources } : {}),
      ...(Object.keys(commands).length ? { commands } : {}),
      ...(Object.keys(synchronizers).length ? { synchronizers } : {}),
      ...(descriptor.initializers.length ? { initializers } : {}),
      ...(descriptor.hasExportContent ? {
        exportContent: (input, signal) =>
          this.callWorker<any>('extension.exportContent', { name, input }, { timeoutMs: this.invokeTimeoutMs, signal }),
      } : {}),
      ...(descriptor.hasImportContent ? {
        importContent: async (input, signal) => {
          await this.callWorker('extension.importContent', { name, input }, { timeoutMs: this.invokeTimeoutMs, signal });
        },
      } : {}),
      invoke: (method, input, caller, signal) =>
        this.callWorker('extension.invoke', { name, method, input, caller }, { timeoutMs: this.invokeTimeoutMs, signal }),
      beginClose: async () => {
        const active = this.worker ?? this.initializingWorker;
        if (!active) return;
        await active.peer.request('extension.beginClose', { name }, { timeoutMs: this.drainTimeoutMs }).catch(() => {});
      },
      close: async () => {
        const active = this.worker ?? this.initializingWorker;
        if (!active) return;
        try {
          await active.peer.request('extension.close', { name }, { timeoutMs: this.drainTimeoutMs });
        } catch (error) {
          if (error instanceof RpcError && error.code === 'request-timeout') {
            await active.child.killTree();
            return;
          }
          if (this.closed) return;
          throw error;
        }
      },
    };
  }

  private async handleWorkerMessage(live: LiveWorker, initial: boolean, method: string, params: unknown): Promise<unknown> {
    if (method === 'host.call.abort') {
      const hostCallId = String((params as Record<string, any> | undefined)?.hostCallId ?? '');
      this.workerToHostCalls.get(hostCallId)?.abort(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const rawHostCallId = (params as Record<string, any> | undefined)?.hostCallId;
    const hostCallId = typeof rawHostCallId === 'string' && rawHostCallId.length > 0 ? rawHostCallId : undefined;
    const rawAmbientCallId = (params as Record<string, any> | undefined)?.ambientCallId;
    const ambientScope = typeof rawAmbientCallId === 'string' && rawAmbientCallId.length > 0
      ? this.ambientReadScopes.get(rawAmbientCallId)
      : undefined;
    const controller = hostCallId ? new AbortController() : undefined;
    if (hostCallId && controller) this.workerToHostCalls.set(hostCallId, controller);
    try {
      const decoded = decodeWorkerRpcPayload(params, controller?.signal);
      if (ambientScope && isReadOnlyHostLookup(method, decoded)) {
        return await ambientScope.runInAsyncScope(() => this.dispatchWorkerMessage(live, initial, method, decoded));
      }
      return await this.dispatchWorkerMessage(live, initial, method, decoded);
    } catch (error) {
      if (error instanceof RevisionConflictError) {
        throw new RpcError(error.message, 'revision-conflict');
      }
      throw error;
    } finally {
      if (hostCallId) this.workerToHostCalls.delete(hostCallId);
    }
  }

  private async dispatchWorkerMessage(live: LiveWorker, initial: boolean, method: string, params: unknown): Promise<unknown> {
    const args = (params ?? {}) as Record<string, any>;
    const host = this.deps.host;
    switch (method) {
      case 'resource.invalidate': {
        const cb = this.resourceInvalidators.get(String(args.subId));
        cb?.(typeof args.error === 'string' ? new Error(args.error) : undefined);
        return;
      }
      case 'resource.pollInterval': {
        const intervalMs = Number(args.intervalMs);
        if (Number.isFinite(intervalMs) && intervalMs >= 100) {
          this.dynamicPollIntervals.set(`${String(args.name)}.${String(args.key)}:${String(args.inputKey)}`, intervalMs);
        }
        return;
      }
      case 'host.extension.register': {
        const name = String(args.name);
        if (!initial && this.hostExtensionDisposers.has(name)) return { ok: true };
        const proxy = this.buildProxyExtension(name, args.descriptor as SerializedProviderDescriptor);
        const dispose = await withExtensionRegistrationOwner(this.owner, () => host.register(name, proxy));
        this.hostExtensionDisposers.set(name, dispose);
        return { ok: true };
      }
      case 'host.extension.dispose': {
        const name = String(args.name);
        const dispose = this.hostExtensionDisposers.get(name);
        this.hostExtensionDisposers.delete(name);
        await dispose?.();
        return { ok: true };
      }
      case 'host.skills.register': {
        const skillId = String(args.skillId);
        const spec = args.spec as { name?: string } | undefined;
        if (!this.deps.skills) return { ok: true };
        const skillName = typeof spec?.name === 'string' ? spec.name : undefined;
        if (skillName) {
          const priorId = this.hostSkillIdsByName.get(skillName);
          if (priorId) {
            this.hostSkillDisposers.get(priorId)?.();
            this.hostSkillDisposers.delete(priorId);
            this.hostSkillIdsByName.delete(skillName);
          }
        }
        const dispose = this.deps.skills.register(spec);
        this.hostSkillDisposers.set(skillId, dispose);
        if (skillName) this.hostSkillIdsByName.set(skillName, skillId);
        return { ok: true };
      }
      case 'host.skills.dispose': {
        const skillId = String(args.skillId);
        this.hostSkillDisposers.get(skillId)?.();
        this.hostSkillDisposers.delete(skillId);
        for (const [skillName, id] of this.hostSkillIdsByName) {
          if (id === skillId) this.hostSkillIdsByName.delete(skillName);
        }
        return { ok: true };
      }
      case 'host.cordis.subscribe': {
        const eventName = String(args.eventName);
        if (this.cordisUnsubscribers.has(eventName) || !this.deps.cordis) return { ok: true };
        if (eventName === 'agent/status') {
          const unsub = this.deps.cordis.onAgentStatus(agent => {
            live.peer.notify('cordis.event', { eventName, payload: { agent } });
          });
          this.cordisUnsubscribers.set(eventName, unsub);
          return { ok: true };
        }
        if (eventName === 'session/event') {
          const unsub = this.deps.cordis.onSessionTurnEvent((session, event) => {
            live.peer.notify('cordis.event', { eventName, payload: { session, event } });
          });
          this.cordisUnsubscribers.set(eventName, unsub);
          return { ok: true };
        }
        return { ok: true };
      }
      case 'host.media.register': {
        const mediaName = String(args.mediaName);
        live.mediaIssuer?.allow(mediaName);
        if (!this.hostMediaDisposers.has(mediaName) && host.media) {
          const remove = host.media.register(mediaName, input =>
            this.callWorker<MediaFile>('media.resolve', { mediaName, input }, { timeoutMs: this.readTimeoutMs }),
          );
          this.hostMediaDisposers.set(mediaName, remove);
        }
        return { ok: true };
      }
      case 'host.media.dispose': {
        const mediaName = String(args.mediaName);
        live.mediaIssuer?.disallow(mediaName);
        const remove = this.hostMediaDisposers.get(mediaName);
        this.hostMediaDisposers.delete(mediaName);
        remove?.();
        return { ok: true };
      }
      case 'host.resource.contextNote': {
        const ctx = this.resourceContexts.get(String(args.callId));
        return ctx ? ctx.note() : undefined;
      }
      case 'host.resource.contextRead': {
        const ctx = this.resourceContexts.get(String(args.callId));
        if (!ctx) throw new Error('Resource read context is no longer active');
        return ctx.read(args.request as ResourceRequest);
      }
      case 'host.command.progress': {
        const progress = this.commandProgress.get(String(args.callId));
        if (progress) await progress(args.value as ResourceValue);
        return { ok: true };
      }
      case 'host.records.declare': {
        host.app.records(args.scope as RecordCollectionScope);
        return { ok: true };
      }
      case 'host.records.call': {
        const collection = host.app.records(args.scope as RecordCollectionScope);
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        switch (op) {
          case 'read': return collection.read(String(callArgs[0]));
          case 'write': return collection.write(String(callArgs[0]), callArgs[1], (callArgs[2] ?? undefined) as any);
          case 'delete': return collection.delete(String(callArgs[0]), (callArgs[1] ?? undefined) as any);
          case 'page': return collection.page((callArgs[0] ?? undefined) as any);
          case 'stats': return collection.stats((callArgs[0] ?? undefined) as any);
          default: throw new Error(`Unsupported host.records operation: ${op}`);
        }
      }
      case 'host.records.subscribe': {
        const subId = String(args.subId);
        const collection = host.app.records(args.scope as RecordCollectionScope);
        const unsub = collection.subscribe(change => {
          live.peer.notify('records.event', { subId, change });
        });
        this.recordUnsubscribers.set(subId, unsub);
        return { ok: true };
      }
      case 'host.records.unsubscribe': {
        const subId = String(args.subId);
        this.recordUnsubscribers.get(subId)?.();
        this.recordUnsubscribers.delete(subId);
        return { ok: true };
      }
      case 'host.core.subscribe': {
        const subId = String(args.subId);
        const cb = (event: any) => { live.peer.notify('core.event', { subId, event }); };
        const subscribe = host.app.core.subscribe as (...subscribeArgs: any[]) => () => void;
        const unsub = typeof args.table === 'string'
          ? subscribe(args.table, cb, args.options)
          : subscribe(cb, args.options);
        this.coreUnsubscribers.set(subId, unsub);
        return { ok: true };
      }
      case 'host.core.unsubscribe': {
        const subId = String(args.subId);
        this.coreUnsubscribers.get(subId)?.();
        this.coreUnsubscribers.delete(subId);
        return { ok: true };
      }
      case 'host.core.call': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        if ((op === 'queryRecords' || op === 'statRecords') && this.deps.core) {
          return (this.deps.core as any)[op](callArgs[0], callArgs[1] ?? undefined);
        }
        const fn = (host.app.core as Record<string, any>)[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported host.core operation: ${op}`);
        return fn(...callArgs);
      }
      case 'host.app.call': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        switch (op) {
          case 'dispatch': return (host.app.dispatch as any)(callArgs[0], callArgs[1], callArgs[2] ?? undefined);
          case 'note': return (host.app.note as any)(...callArgs);
          case 'send': return (host.app.send as any)(...callArgs);
          case 'infer': return (host.app.infer as any)(...callArgs);
          case 'stopRun': return (host.app.stopRun as any)(...callArgs);
          case 'publishNodeEvent': return (host.app.publishNodeEvent as any)(...callArgs);
          case 'synchronizers.refresh': return host.app.synchronizers.refresh(String(callArgs[0]));
          case 'skillConnections.get': return host.app.skillConnections.get(String(callArgs[0]));
          case 'skillConnections.list': return host.app.skillConnections.list(typeof callArgs[0] === 'string' ? callArgs[0] : undefined);
          case 'skillBindings.forNote': return host.app.skillBindings.forNote(String(callArgs[0]));
          case 'recordResolver.resolve': return (host.app.recordResolver.resolve as any)(callArgs[0]);
          default: {
            if (op.startsWith('engine.')) {
              const engineOp = op.slice('engine.'.length);
              const engine = host.app.requireEngine() as Record<string, any>;
              if (typeof engine[engineOp] !== 'function') throw new Error(`Unsupported engine operation: ${engineOp}`);
              return engine[engineOp](...callArgs);
            }
            throw new Error(`Unsupported host.app operation: ${op}`);
          }
        }
      }
      case 'host.credentials.call': {
        if (!host.credentials) throw new Error('Host credentials capability unavailable');
        if (args.op === 'describe') return host.credentials.describe(String(args.ref));
        if (args.op === 'resolve') return host.credentials.resolve(String(args.ref));
        throw new Error(`Unsupported credentials operation: ${args.op}`);
      }
      case 'host.sessions.call': {
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        if (args.op === 'rename') return host.sessions.rename(String(callArgs[0]), String(callArgs[1]));
        if (args.op === 'ensureContext') return host.sessions.ensureContext(String(callArgs[0]), String(callArgs[1]), String(callArgs[2]));
        throw new Error(`Unsupported sessions operation: ${args.op}`);
      }
      case 'host.wechat.call': {
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        if (args.op === 'install') {
          const input = callArgs[0] as any;
          return host.wechatRuntime.install({
            ...input,
            signal: input?.signal instanceof AbortSignal ? input.signal : AbortSignal.timeout(60_000),
          });
        }
        if (args.op === 'inspectProcesses') {
          const sig = callArgs[0];
          return host.wechatRuntime.inspectProcesses(sig instanceof AbortSignal ? sig : AbortSignal.timeout(10_000));
        }
        throw new Error(`Unsupported wechatRuntime operation: ${args.op}`);
      }
      case 'host.runtime.misc': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        const fn = (host.runtime as unknown as Record<string, any>)[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported runtime.${op} operation`);
        return fn(...callArgs);
      }
      case 'host.runtime.store': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        const fn = (host.runtime.store as Record<string, any>)[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported runtime.store operation: ${op}`);
        return fn(...callArgs);
      }
      case 'host.runtime.db': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        const fn = (host.runtime.db as Record<string, any> | undefined)?.[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported runtime.db operation: ${op}`);
        return fn(...callArgs);
      }
      case 'host.runtime.schedules': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        const fn = (host.runtime.schedules as Record<string, any> | undefined)?.[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported runtime.schedules operation: ${op}`);
        return fn(...callArgs);
      }
      case 'host.runtime.notes': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        if (op === 'activate') throw new Error('Isolated providers cannot call runtime.notes.activate directly');
        const fn = (host.runtime.notes as Record<string, any> | undefined)?.[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported runtime.notes operation: ${op}`);
        return fn(...callArgs);
      }
      case 'host.runtime.notifications': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        const fn = (host.runtime.notifications as Record<string, any> | undefined)?.[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported runtime.notifications operation: ${op}`);
        return fn(...callArgs);
      }
      case 'host.runtime.agent': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        const fn = (host.runtime.agent as Record<string, any> | undefined)?.[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported runtime.agent operation: ${op}`);
        return fn(...callArgs);
      }
      case 'host.runtime.previews': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        const fn = (host.runtime.previews as Record<string, any> | undefined)?.[op];
        if (typeof fn !== 'function') throw new Error(`Unsupported runtime.previews operation: ${op}`);
        return fn(...callArgs);
      }
      case 'host.runtime.resources': {
        const op = String(args.op);
        const callArgs: unknown[] = Array.isArray(args.args) ? args.args : [];
        if (!host.runtime.resources) throw new Error('Host runtime.resources unavailable');
        if (op === 'read') return host.runtime.resources.read(callArgs[0] as any, callArgs[1] as any);
        if (op === 'readPublished' && host.runtime.resources.readPublished) {
          return host.runtime.resources.readPublished(callArgs[0] as any, callArgs[1] as any);
        }
        if (op === 'hold' && host.runtime.resources.hold) {
          const holdId = randomUUID();
          const release = await host.runtime.resources.hold(callArgs[0] as any, callArgs[1] as any);
          this.resourceHolds.set(holdId, release);
          return { holdId };
        }
        if (op === 'releaseHold') {
          const holdId = String(callArgs[0]);
          this.resourceHolds.get(holdId)?.();
          this.resourceHolds.delete(holdId);
          return { ok: true };
        }
        throw new Error(`Unsupported runtime.resources operation: ${op}`);
      }
      case 'host.runtime.extensions':
        if (!host.runtime.extensions) throw new Error('Host runtime.extensions unavailable');
        return host.runtime.extensions.request(String(args.extension), String(args.method), args.input as any, args.options as any);
      case 'host.runtime.events':
        if (!host.runtime.events) throw new Error('Host runtime.events unavailable');
        return host.runtime.events.publish(String(args.name), args.payload as any, args.options as any);
      default:
        throw new Error(`Unknown worker->host RPC method: ${method}`);
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      for (const remove of this.hostMediaDisposers.values()) { try { remove(); } catch {} }
      this.hostMediaDisposers.clear();
      this.clearWorkerSubscriptions();
      this.remoteSubscriptions.clear();
      this.resourceInvalidators.clear();
      this.dynamicPollIntervals.clear();

      const live = this.worker ?? this.initializingWorker;
      if (live) {
        try {
          await live.peer.request('provider.shutdown', {}, { timeoutMs: this.drainTimeoutMs });
        } catch {
          // A hung syscall or uncaught error in the worker cannot block host teardown.
        }
        live.mediaIssuer?.revoke();
        await Promise.allSettled([
          live.peer.close(new Error(`Provider closed: ${this.packageName}`)),
          live.child.killTree(),
        ]);
        if (this.worker === live) this.worker = undefined;
        if (this.initializingWorker === live) this.initializingWorker = undefined;
      }

      const disposers = [...this.hostExtensionDisposers.values()];
      this.hostExtensionDisposers.clear();
      await Promise.allSettled(disposers.map(dispose => dispose()));
    })();
    return this.closing;
  }
}

export function createIsolatedPluginRunner(deps: {
  readonly host: WorkaExtensionHost;
  readonly core?: Pick<CoreStore, 'queryRecords' | 'statRecords'>;
  readonly media?: MediaCapabilities;
  readonly skills?: IsolatedPluginSkillsBridge;
  readonly cordis?: IsolatedPluginCordisBridge;
  readonly packageRoot?: string;
  readonly budgets?: ProviderProcessBudgets;
}): IsolatedPluginRunner {
  const active = new Map<string, ProviderProcess>();
  let mounting = 0;
  let paused = false;
  return {
    get active() { return active; },
    pause() { paused = true; },
    resume() { paused = false; },
    isIdle() { return active.size === 0 && mounting === 0; },
    async mount(spec) {
      if (paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
      mounting++;
      try {
        const existing = active.get(spec.id);
        if (existing) await existing.close();
        const proc = new ProviderProcess(spec, deps);
        await proc.start();
        active.set(spec.id, proc);
        return {
          get id() { return proc.id; },
          get packageName() { return proc.packageName; },
          get directory() { return proc.directory; },
          get filename() { return proc.filename; },
          get owner() { return proc.owner; },
          async close() {
            if (active.get(spec.id) === proc) active.delete(spec.id);
            await proc.close();
          },
        };
      } finally {
        mounting--;
      }
    },
    async close() {
      const handles = [...active.values()];
      active.clear();
      await Promise.allSettled(handles.map(handle => handle.close()));
    },
  };
}

export function isolatedEntryRecord(handle: Pick<IsolatedPluginHandle, 'id' | 'directory' | 'filename'>) {
  return {
    id: handle.id,
    disabled: false,
    options: { name: handle.filename, group: false },
    ctx: { baseUrl: pathToFileURL(resolve(handle.directory, 'package.json')).href },
  };
}
