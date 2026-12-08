import { HttpError } from '../http/status-error';
import { ownCapabilities } from '../application/capabilities';
import { componentActivityFeed } from "./activity-feed";
import { observableRecord } from '../resources/signal';
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute } from "node:path";

import type {
  WorkbenchComponentDefinition,
  ComponentBackend,
  ComponentBackendContext,
  ComponentView,
  WorkbenchContext,
} from "@dsh-workbench/runtime/internal";
import { thawJson } from "../core/store";

/** Explicit application ports; the composition root is never a dependency. */
export interface ComponentCapabilities {
  readonly core: Pick<import('../core/store').CoreStore, 'dependencies' | 'getExecution' | 'getExecutionMeta' | 'getNote' | 'getSession' | 'listNotes' | 'listNotificationProjected' | 'listSessions' | 'queryExecutionMeta' | 'readRecord' | 'subscribe' | 'updateRecord'>;
  readonly dataRoot: string;
  readonly native: Pick<import('../harness').HarnessAdapter, 'modelCatalog' | 'selectModel' | 'requestActivity' | 'interactions'>;
  readonly resources: import('../resources/registry').ResourceRegistry;
  readonly send: import('../application/sessions').SessionApplication['send'];
  readonly ensureWorkspaceSession: import('../application/sessions').SessionApplication['ensureWorkspaceSession'];
  readonly sessionView: import('../application/queries').WorkbenchQueries['sessionView'];
  readonly stopRun: import('../application/sessions').SessionApplication['stopRun'];
  readonly work: import('../application/sessions').SessionApplication['work'];
  readonly workbenchLayout: Pick<import('../components/layout').WorkbenchLayout, 'latest' | 'preview' | 'apply' | 'undo'>;
  readonly workspaceRoot: string;
}

interface Entry {
  definition: WorkbenchComponentDefinition;
  backend?: ComponentBackend;
  controller: AbortController;
  closing: boolean;
  ready?: Promise<void>;
  disposal?: Promise<void>;
  pending: Set<Promise<unknown>>;
  disposers: (() => void | Promise<void>)[];
  clients: Map<
    string,
    WorkbenchContext & { seenAt: number; enteredAt: number }
  >;
  enabled: boolean;
  registered: boolean;
  transition: Promise<void>;
  runtimeStop?: Promise<void>;
  report?: (context:WorkbenchContext)=>void;
  position?: { x: number; y: number; space?: "screen" | "canvas" };
}
export class WorkbenchComponents {
  private listeners = new Set<() => void>();
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() { for (const listener of this.listeners) listener(); }
  private entries = new Map<string, Entry>();
  private stopped = false;
  private documents = new Map<
    string,
    { title: string; path: string; root: string; linkBase: string }
  >();
  memoryDocuments() {
    return [...this.documents.values()];
  }
  private readonly app: ComponentCapabilities;
  constructor(
    host: ComponentCapabilities,
    readonly now = Date.now,
  ) {
    this.app = ownCapabilities(host, ['core', 'dataRoot', 'native', 'resources', 'send', 'ensureWorkspaceSession', 'sessionView', 'stopRun', 'work', 'workbenchLayout', 'workspaceRoot']);}
  async register(definition: WorkbenchComponentDefinition) {
    if (this.stopped) throw new Error("ComponentCapabilities is closing");
    if (definition.sdkVersion !== 1)
      throw new Error("Unsupported component SDK version");
    if (
      !/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(definition.id) ||
      this.entries.has(definition.id)
    )
      throw new Error("Invalid or duplicate component id");
    const entry: Entry = {
      definition,
      controller: new AbortController(),
      closing: false,
      pending: new Set(),
      disposers: [],
      clients: new Map(),
      enabled: true,
      registered: false,
      transition: Promise.resolve(),
    };
    this.entries.set(definition.id, entry);
    entry.ready = (async () => {
      await this.assetAt(definition, definition.view.entry);
      const saved = await this.app.core.readRecord<{
        enabled: boolean;
        position?: { x: number; y: number; space?: "screen" | "canvas" };
      }>("records", `component:${definition.id}:$presentation`);
      entry.enabled = saved?.value.enabled ?? true;
      entry.position = (saved?.value.position?.space ?? "screen") === (definition.placement.space ?? "screen") ? saved?.value.position : undefined;
      entry.controller.signal.throwIfAborted();
      if (entry.enabled) await this.startRuntime(entry);
    })();
    try {
      await entry.ready;
      entry.controller.signal.throwIfAborted();
      entry.registered = true;
    } catch (error) {
      await this.dispose(entry);
      throw error;
    }
    this.changed();
    return () => this.dispose(entry);
  }
  private async startRuntime(entry: Entry) {
    entry.backend = await entry.definition.setup(this.context(entry));
    entry.controller.signal.throwIfAborted();
    for (const [name, query] of Object.entries(entry.backend.queries ?? {})) {
      entry.disposers.push(this.app.resources.register(`component.${entry.definition.id}.${name}`, {
        version: entry.definition.version,
        load: async input => JSON.parse(JSON.stringify(await query(input as Record<string, any>) ?? null)),
      }));
    }
  }
  private stopRuntime(entry: Entry): Promise<void> {
    if (entry.runtimeStop) return entry.runtimeStop;
    entry.controller.abort();
    entry.clients.clear();
    const backend = entry.backend;
    entry.backend = undefined;
    entry.report = undefined;
    entry.runtimeStop = Promise.resolve().then(async () => {
      // Drain query resources before closing the backend they still use.
      const results = await Promise.allSettled(entry.disposers.splice(0).map(dispose => {
        try { return Promise.resolve(dispose()); }
        catch (error) { return Promise.reject(error); }
      }));
      results.push(...await Promise.allSettled([Promise.resolve().then(() => backend?.close())]));
      await Promise.allSettled([...entry.pending]);
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Component cleanup failed');
    });
    return entry.runtimeStop;
  }
  private dispose(entry: Entry): Promise<void> {
    if (entry.disposal) return entry.disposal;
    entry.closing = true;
    entry.clients.clear();
    entry.disposal = Promise.resolve().then(async () => {
      await entry.ready?.catch(() => {});
      await entry.transition.catch(() => {});
      try { await this.stopRuntime(entry); }
      finally {
        if (this.entries.get(entry.definition.id) === entry) this.entries.delete(entry.definition.id);
        this.changed();
      }
    });
    entry.controller.abort();
    return entry.disposal;
  }
  async close() {
    this.stopped = true;
    const results = await Promise.allSettled(
      [...this.entries.values()].map((e) => this.dispose(e)),
    );
    const failures = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (failures.length)
      throw new AggregateError(
        failures.map((r) => r.reason),
        "组件关闭失败",
      );
  }
  list(): ComponentView[] {
    return [...this.entries.values()]
      .filter((e) => e.registered && !e.closing)
      .map((e) => ({
        id: e.definition.id,
        title: e.definition.title,
        version: e.definition.version,
        source: `/workbench/components/${encodeURIComponent(e.definition.id)}/view/`,
        placement: { ...e.definition.placement, ...e.position },
        enabled: e.enabled,
      }));
  }
  contextForSession(id: string) {
    return [...this.entries.values()]
      .map((e) => e.backend?.context?.(id) ?? "")
      .filter(Boolean)
      .join("\n");
  }
  private entry(id: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.closing) throw new HttpError(404, "组件未安装或已卸载", "not-found");
    return entry;
  }
  report(id:string,context:WorkbenchContext) {
    const entry=this.entry(id);
    if(!entry.enabled||entry.closing)return {accepted:false};
    entry.report?.(context);entry.backend?.onPresence?.(context);return {accepted:true};
  }
  async invoke(
    id: string,
    method: string,
    input: Record<string, any>,
    caller?: { kind: string },
    command?: import('../resources/commands').CommandContext,
  ) {
    const e = this.entry(id);
    if (!e.enabled) throw new Error("组件已停用");
    if (!e.backend) throw new Error("组件尚未就绪");
    const backend = e.backend, controller = e.controller;
    const task = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      command?.signal.throwIfAborted();
      return backend.invoke(method, input, caller, command ? {...command, signal:AbortSignal.any([command.signal,controller.signal])} : undefined);
    });
    e.pending.add(task);
    try {
      return await task;
    } finally {
      e.pending.delete(task);
    }
  }
  async query(id: string, name: string, input: Record<string, any>) {
    const entry = this.entry(id);
    if (!entry.enabled || !entry.backend?.queries?.[name]) throw new Error('Unknown or disabled component query');
    const result = await this.app.resources.read({name: `component.${id}.${name}`,input}, {workspace:this.app.workspaceRoot,access:`component:${id}`});
    if (result.error) throw new Error(result.error);
    return result.data;
  }
  async settings(
    id: string,
    patch: { enabled?: boolean; position?: { x: number; y: number; space?: "screen" | "canvas" } },
  ) {
    const e = this.entry(id);
    const transition = e.transition.catch(() => {}).then(async () => {
      this.entry(id);
      const enabled = patch.enabled ?? e.enabled;
      const position = patch.position ?? e.position;
      const restoring = enabled && !e.enabled;
      if (restoring) {
        await e.runtimeStop;
        e.controller = new AbortController();
        e.runtimeStop = undefined;
      }
      try {
        if (restoring) await this.startRuntime(e);
        if (enabled) e.controller.signal.throwIfAborted();
        await this.app.core.updateRecord("records", `component:${id}:$presentation`, () => ({ enabled, position }));
      } catch (error) {
        if (restoring) await this.stopRuntime(e);
        throw error;
      }
      e.enabled = enabled;
      e.position = position;
      if (!enabled) e.clients.clear();
      this.changed();
      if (!enabled) await this.stopRuntime(e);
    });
    e.transition = transition;
    return transition;
  }
  async asset(id: string, path: string) {
    const e = this.entry(id);
    return this.assetAt(
      e.definition,
      path === "index.html" ? e.definition.view.entry : path,
    );
  }
  private async assetAt(d: WorkbenchComponentDefinition, path: string) {
    const root = await realpath(d.view.assetsRoot),
      file = await realpath(resolve(root, path));
    const rel = relative(root, file);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel))
      throw new HttpError(403, "组件资源路径越界");
    return file;
  }
  private context(e: Entry): ComponentBackendContext {
    const nowFn = this.now,
      documents = this.documents;
    const id = e.definition.id,
      prefix = `component:${id}:`,
      app = this.app;
    const root = resolve(app.dataRoot, "components", ...id.split("/"));
    const controller = e.controller;
    const internalState = {
      read: async <T>(key: string) =>
        thawJson((await app.core.readRecord<T>("records", prefix + key))?.value),
      write: async <T>(key: string, value: T) => {
        await app.core.updateRecord("records", prefix + key, () => value);
      },
      update: async <T>(key: string, update: (current: T | undefined) => T) => {
        const row = await app.core.updateRecord<T>(
          "records",
          prefix + key,
          update,
        );
        return thawJson(row.value);
      },
    };
    const checkKey = (key: string) => {
      if (this.entries.get(id) !== e || e.controller !== controller) throw new Error("组件已卸载");
      if (!key || key.startsWith("$")) throw new Error("保留的组件状态键");
    };
    const state: ComponentBackendContext["state"] = {
      async read(key) {
        checkKey(key);
        return internalState.read(key);
      },
      async write(key, value) {
        checkKey(key);
        return internalState.write(key, value);
      },
      async update(key, fn) {
        checkKey(key);
        return internalState.update(key, fn);
      },
    };
    const selectedSessions = new Set<string>();
    type Selection = {
      provider: string;
      model: string;
      reasoningEffort?: string;
    };
    let sessionQueue: Promise<unknown> = Promise.resolve();
    const sessions = async () =>
      (await internalState.read<Record<string, string>>("$sessions")) ?? {};
    const assertSession = async (sessionId: string) => {
      if (!Object.values(await sessions()).includes(sessionId))
        throw new Error("会话不属于此组件");
    };
    const assertRun = async (runId: string) => {
      const row = await app.core.getExecution(runId);
      if (!row?.value.sessionId) throw new Error("找不到组件任务");
      await assertSession(row.value.sessionId);
      return row.value;
    };
    const presence = observableRecord(app.core.dependencies, `component:${id}:presence`, { revision: 0 });
    const presenter = () => {
      void presence.revision;
      if (!e.enabled || e.closing || controller.signal.aborted) return;
      const now = this.now();
      for (const [key, c] of e.clients)
        if (now - c.seenAt > 90000) e.clients.delete(key);
      return [...e.clients.values()]
        .filter((c) => c.visible && now - c.lastActivity < 600000)
        .sort(
          (a, b) => b.lastActivity - a.lastActivity || b.seenAt - a.seenAt,
        )[0];
    };
    let presenceTimer: ReturnType<typeof setTimeout> | undefined;
    let selectedPresence = '';
    const updatePresence = () => {
      clearTimeout(presenceTimer);
      const selected = presenter();
      const signature = JSON.stringify(selected && [selected.clientId, selected.desktopId, selected.busy, selected.visible]);
      if (signature !== selectedPresence) { selectedPresence = signature; presence.revision++; }
      const deadlines = [...e.clients.values()].flatMap(client => [client.seenAt + 90001, client.lastActivity + 600001]).filter(time => time > this.now());
      if (deadlines.length) { presenceTimer = setTimeout(updatePresence, Math.min(...deadlines) - this.now()); presenceTimer.unref?.(); }
    };
    e.disposers.push(() => clearTimeout(presenceTimer));
    return {
      reactive: initial => observableRecord(app.core.dependencies, `component:${id}:${randomUUID()}`, initial),
      owner: { kind: "workbench-component", componentId: id },
      dataRoot: root,
      workspaceRoot: app.workspaceRoot,
      signal: controller.signal,
      state,
      activity: {
        current: presenter,
        report: e.report = input => {
          if (e.closing || controller.signal.aborted) return;
          const now = nowFn(), previous = e.clients.get(input.clientId);
          if(!input.visible)e.clients.delete(input.clientId);
          else e.clients.set(input.clientId, {...input,lastActivity:Math.min(now,input.lastActivity),seenAt:now,enteredAt:previous?.visible?previous.enteredAt:now});
          updatePresence();
        },
      },
      events: {
        subscribe(resource, listener) {
          const dispose = app.core.subscribe(resource, listener);
          e.disposers.push(dispose);
          return dispose;
        },
      },
      notes: {
        lookup: async (desktopId) =>
          (await app.core.listNotes(desktopId ? { desktopId } : {})).map(
            (n) => ({
              id: n.key,
              name: n.value.name,
              purpose: n.value.purpose,
            }),
          ),
        exists: async (id) => Boolean(await app.core.getNote(id)),
      },
      activityFeed: componentActivityFeed(app.core, app.sessionView?.bind(app), dispose=>e.disposers.push(dispose), app.native.requestActivity && {
        requestActivity: (sessionId,requestId,afterSeq) => app.native.requestActivity(sessionId,requestId,afterSeq),
        needsInput: sessionId => app.native.interactions().some(item => item.sessionId === sessionId),
      }),
      notifications: {
        read: async (id) =>
          thawJson((await app.core.readRecord("notifications", id))?.value),
      },
      memory: {
        document(name, shared = false) {
          if (!/^[a-z][a-z0-9-]*$/.test(name))
            throw new Error("Invalid document name");
          const path = shared
            ? resolve(
                app.dataRoot,
                "memory/topics",
                `component-${encodeURIComponent(id)}.${name}.md`,
              )
            : resolve(root, `${name}.md`);
          const directory = shared ? resolve(app.dataRoot, "memory") : root;
          documents.set(path, {
            title: `${e.definition.title} · ${name}`,
            path,
            root: directory,
            linkBase: directory,
          });
          return path;
        },
      },
      agent: {
        ensureSession: (key, title) => {
          const job = sessionQueue
            .catch(() => {})
            .then(async () => {
              controller.signal.throwIfAborted();
              let map = await sessions(),
                sessionId = Object.hasOwn(map, key) ? map[key] : undefined;
              if (!sessionId) {
                sessionId = `component-${randomUUID()}`;
                map = { ...map, [key]: sessionId };
                await internalState.write("$sessions", map);
              }
              await app.ensureWorkspaceSession(sessionId, title);
              return sessionId;
            });
          sessionQueue = job;
          e.pending.add(job);
          void job.finally(() => e.pending.delete(job)).catch(() => {});
          return job;
        },
        exists: async (sessionId) =>
          Boolean(await app.core.getSession(sessionId)),
        models: () => app.native.modelCatalog(),
        selectModel: async (sessionId, selection) => {
          controller.signal.throwIfAborted();
          await assertSession(sessionId);
          const result = await app.native.selectModel(sessionId, selection);
          await internalState.update<Record<string, Selection>>(
            "$models",
            (current) => ({ ...current, [sessionId]: selection }),
          );
          selectedSessions.add(sessionId);
          return result;
        },
        send: async (sessionId, content, proactive) => {
          controller.signal.throwIfAborted();
          await assertSession(sessionId);
          if (!selectedSessions.has(sessionId)) {
            const selection = (
              await internalState.read<Record<string, Selection>>("$models")
            )?.[sessionId];
            if (selection) await app.native.selectModel(sessionId, selection);
            selectedSessions.add(sessionId);
          }
          controller.signal.throwIfAborted();
          return app.send(
            { sessionId, content },
            { kind: proactive ? "schedule" : "user" },
          );
        },
        result: async (runId) => {
          await assertRun(runId);
          await app.work.get(runId);
          return assertRun(runId);
        },
        stop: async (runId) => {
          await assertRun(runId);
          return app.stopRun(runId);
        },
      },
      layout: {
        latest: (desktopId, applied) =>
          app.workbenchLayout.latest(desktopId, applied),
        preview: (desktopId, topics) =>
          app.workbenchLayout.preview(desktopId, topics),
        apply: (desktopId, planId) =>
          app.workbenchLayout.apply(desktopId, planId),
        undo: (desktopId, planId) =>
          app.workbenchLayout.undo(desktopId, planId),
      },
    };
  }
}
