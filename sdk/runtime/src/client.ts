import { noteFilesClient } from './note-file-client';
import type { NoteFiles } from './note-files';
import { linkInterfaceClient } from './link-interface';
import {waitForCommand} from './resources';
import {isCommandOutcomeError} from './command-outcome-error';
import type { ResourcesClient, ResourceSnapshot, CommandsClient, ActionOptions } from './resources';
import type { NoteNavigationTarget } from './note-links';
import { createIframeRuntimeBridge, type IframeRuntimeBridge } from "./bridge";
import { mutateWithRetry } from "./store";
import type {
  Unsubscribe,
  JsonValue,
  JsonObject,
  NoteId,
  NoteLookupQuery,
  NoteRuntimeIdentity,
  NoteSummary,
  StoreHost,
  StoreRef,
  StoreSnapshot,
  StoreUpdateOptions,
  StoreUpdateRequest,
} from "./types";

/** One background reason a note view holds while it must keep running. */
export interface BackgroundHoldSpec {
  /** Stable identity of the held thing (for example one preview candidate). */
  key: string;
  reason?: string;
  /** Conditions the interface may use to release the hold on its own. */
  until?: readonly string[];
  maxIdleMs?: number;
}
export interface BackgroundEntry {
  noteId: string;
  key: string;
  reason?: string;
  since: number;
}

/** Host execution facts; business state must not own a loading flag. */
export interface NoteActivityRun {
  id: string;
  sessionId?: string;
  status: string;
  startedAt?: string;
  updatedAt?: string;
  error?: string;
}
export interface NoteActivitySnapshot {
  activeRun?: NoteActivityRun;
  latestRun?: NoteActivityRun;
}

export interface Runtime {
  linkInterface(recordId: string, linkId: string): import('./link-interface').LinkInterface;
  readonly files: NoteFiles;
  readonly resources: ResourcesClient;
  readonly commands: CommandsClient;
  readonly activity: {
    get(): Promise<NoteActivitySnapshot>;
    subscribe(listener: (snapshot: NoteActivitySnapshot) => void): Unsubscribe;
  };
  readonly note: NoteRuntimeIdentity;
  readonly store: StoreHost;
  readonly notes: {
    lookup(query: NoteLookupQuery): Promise<NoteSummary[]>;
    read(noteId: NoteId): Promise<NoteSummary>;
  };
  readonly navigation: {
    open(target: NoteNavigationTarget): Promise<void>;
  };
  invokeAction<T = JsonValue>(name: string, input?: JsonValue, options?: ActionOptions): Promise<T>;
  /** Open this note’s first-use guide without starting a model or background work. */
  openSetup(): Promise<void>;
  openLinkedNote(key:string, direction:"source"|"target"): Promise<void>;
  openSession(sessionId: string): Promise<void>;
  /** Send a current note-owned proposal after a user gesture. */
  requestFromNote(query:string, input:JsonValue, requestId:string): Promise<{sessionId:string}>;
  openNote(noteId: string, itemId?: string): Promise<void>;
  copyText(text: string): Promise<void>;
  /** Opt out of the host card fill and shadow for an authored compact silhouette. */
  setCompactSurface(surface: "card" | "transparent"): Promise<void>;
  /** Opens an http(s) link beside the workbench instead of navigating the widget. */
  openExternal(url: string): Promise<void>;
  resolvePreviewUrl(url: string): Promise<string>;
  /**
   * Asks the interface to keep this view mounted while it still has work to do,
   * even after its surface (detail drawer) closes or another note opens. The
   * interface may refuse or release later; `list` reports what is alive.
   */
  readonly background: {
    hold(spec: BackgroundHoldSpec): Promise<{ accepted: boolean; key: string }>;
    release(key: string): Promise<{ released: boolean; key: string }>;
    list(): Promise<BackgroundEntry[]>;
  };
}

export interface BridgeRuntimeOptions {
  bridge: IframeRuntimeBridge;
  note: NoteRuntimeIdentity;
}

function asJson(value: unknown): JsonValue {
  return value as JsonValue;
}

export class BridgeRuntime implements Runtime {
  readonly files: NoteFiles;
  readonly resources: ResourcesClient;
  readonly commands: CommandsClient;
  readonly activity: Runtime["activity"];
  readonly note: NoteRuntimeIdentity;
  readonly store: StoreHost;
  readonly notes: Runtime["notes"];
  readonly navigation: Runtime["navigation"];
  readonly background: Runtime["background"];

  linkInterface(recordId: string, linkId: string) {
    return linkInterfaceClient(<T>(operation: import('./link-interface').LinkInterfaceOperation) =>
      this.bridge.request<T>('notes.linkInterface', asJson({ recordId, linkId, ...operation })));
  }

  constructor(private readonly bridge: IframeRuntimeBridge, options: Omit<BridgeRuntimeOptions, "bridge">) {
    this.note = { ...options.note };
    this.files = { ...noteFilesClient((method,args) => bridge.request(method, asJson(args))),
      nativeAvailable: () => this.bridge.request<boolean>('files.nativeAvailable', {}),
      openNative: (ref, operation) => this.bridge.request<void>('files.openNative', asJson({ ref, operation })),
    };
    this.commands = {
      invoke: (name, input, options) => bridge.request('commands.invoke', { name, ...(input === undefined ? {} : { input }), requestId: options?.requestId ?? crypto.randomUUID() }, { signal: options?.signal }),
      cancel: executionId => bridge.request('commands.cancel', { executionId }),
    };
    this.resources = {
      retain: async (resource: import('./resources').ResourceRequest) => {
        if (!resource.retentionId) return () => {};
        const retentionId = resource.retentionId;
        try { await bridge.request('resources.retain', asJson({ resource: { ...resource, displayContract: 1, retentionId }, displayContract: 1 })); }
        catch (error) {
          if (error instanceof Error && error.name === 'TimeoutError') void bridge.request('resources.release', { retentionId }).catch(() => {});
          throw error;
        }
        let released = false;
        return () => { if (released) return; released = true; return bridge.request<void>('resources.release', { retentionId }); };
      },
      read: <T = JsonValue>(resource: import('./resources').ResourceRequest) => bridge.request<ResourceSnapshot<T>>('resources.read', asJson({ resource: { ...resource, displayContract: 1 }, displayContract: 1 })),
      revalidate: <T = JsonValue>(resource: import('./resources').ResourceRequest) => bridge.request<ResourceSnapshot<T>>('resources.revalidate', asJson({ resource: { ...resource, displayContract: 1 }, displayContract: 1 })),
      subscribe: (resource, listener) => bridge.subscribeResource({ ...resource, displayContract: 1 }, listener),
    };
    this.activity = {
      get: () => this.bridge.request<NoteActivitySnapshot>("activity.get"),
      subscribe: listener => this.bridge.onActivity(value => listener(value as unknown as NoteActivitySnapshot)),
    };
    const readState = async <T = JsonValue>(ref: StoreRef): Promise<StoreSnapshot<T>> => {
      const snapshot = await this.resources.read<StoreSnapshot<T>>({ name: 'state', input: asJson({ ref }) });
      if (snapshot.error) throw new Error(snapshot.error);
      if (!snapshot.data) throw new Error('State resource returned no snapshot');
      return snapshot.data;
    };
    const subscribeState = <T = JsonValue>(ref: StoreRef, listener: (snapshot: StoreSnapshot<T>) => void | Promise<void>) =>
      this.resources.subscribe<StoreSnapshot<T>>({ name: 'state', input: asJson({ ref }) }, snapshot => {
        if (snapshot.data && !snapshot.error) void listener(snapshot.data);
      });
    this.store = {
      read: readState,
      readMany: <T = JsonValue>(refs: StoreRef[]) => Promise.all(refs.map(async ref => {
        const key = typeof ref === 'string' ? ref : ref.id;
        try { return { ref: key, snapshot: await readState<T>(ref) }; }
        catch (error) { return { ref: key, error: error instanceof Error ? error.message : String(error) }; }
      })),
      update: <T extends JsonObject = JsonObject>(ref: StoreRef, request: StoreUpdateRequest<T>, updateOptions?: StoreUpdateOptions) =>
        this.bridge.request<StoreSnapshot<T>>("store.update", asJson({ ref, request, ...(updateOptions === undefined ? {} : { options: updateOptions }) })),
      mutate: (ref, fn, options) => mutateWithRetry(this.store, ref, fn, options),
      subscribe: subscribeState,
    };
    this.notes = {
      lookup: (query) => this.bridge.request<NoteSummary[]>("notes.lookup", asJson({ query })),
      read: (noteId) => this.bridge.request<NoteSummary>("notes.read", asJson({ noteId })),
    };
    this.navigation = {
      open: target => 'href' in target ? this.bridge.request<void>('ui.navigate', asJson(target)) : this.openNote(target.noteId, target.recordId),
    };
    this.background = {
      hold: (spec) => this.bridge.request("background.hold", asJson({ ...spec })),
      release: (key) => this.bridge.request("background.release", asJson({ key })),
      list: () => this.bridge.request<BackgroundEntry[]>("background.list", asJson({})),
    };
  }

  async invokeAction<T = JsonValue>(name: string, input?: JsonValue, options?: ActionOptions): Promise<T> {
    const command = await this.commands.invoke(name, input, options);
    try { return await waitForCommand<T>(this.resources,command,options); }
    catch (cause) {
      // A local subscription failure is not a terminal host outcome. Preserve
      // its admitted command reference so callers can inspect without replay.
      if (isCommandOutcomeError(cause)) throw cause;
      // Do not mutate a shared AbortSignal.reason or transport error instance.
      const error = cause instanceof Error ? cause : new Error(String(cause));
      throw Object.assign(new Error(error.message,{cause:error}),{name:error.name,executionId:command.executionId});
    }
  }


  async setCompactSurface(surface: "card" | "transparent"): Promise<void> { await this.bridge.request("ui.setCompactSurface", { surface }); }

  async copyText(text: string): Promise<void> { await this.bridge.request('ui.copyText',{text}); }

  async openExternal(url: string): Promise<void> { await this.bridge.request('ui.openExternal',{url}); }
  async resolvePreviewUrl(url: string): Promise<string> { return this.bridge.request<string>('ui.resolvePreviewUrl', {url}); }


  async openLinkedNote(key:string,direction:"source"|"target"): Promise<void> {
    const snapshot=await this.resources.read<Array<{key:string;enabled:boolean;from:{noteId:string};to:{noteId:string}}>>({name:'links',input:{}});
    if(snapshot.error)throw new Error(snapshot.error);
    const candidates=(snapshot.data??[]).filter(link=>link.enabled&&link.key===key&&(direction==='source'?link.to.noteId:link.from.noteId)===this.note.id);
    const ids=[...new Set(candidates.map(link=>direction==='source'?link.from.noteId:link.to.noteId))];
    if(ids.length!==1){await this.openSetup();return;}
    await this.openNote(ids[0]!);
  }

  async openSetup(): Promise<void> { await this.bridge.request('ui.openSetup', {}); }

  async openNote(noteId: string, itemId?: string): Promise<void> {
    await this.bridge.request('ui.openNote', { noteId, ...(itemId ? {itemId} : {}) });
  }

  async openSession(sessionId: string): Promise<void> {
    await this.bridge.request('ui.openSession', { sessionId });
  }

  async requestFromNote(query:string,input:JsonValue,requestId:string):Promise<{sessionId:string}> {
    return this.bridge.request('ui.requestFromNote',{query,input,requestId});
  }
}

export function createBridgeRuntime(options: BridgeRuntimeOptions): BridgeRuntime {
  return new BridgeRuntime(options.bridge, { note: options.note });
}

export function createIframeRuntime(options: {
  parent: Parameters<typeof createIframeRuntimeBridge>[0]["parent"];
  self?: Parameters<typeof createIframeRuntimeBridge>[0]["self"];
  parentSource: unknown;
  token: string;
  parentOrigin?: string;
  note: NoteRuntimeIdentity;
}): { runtime: BridgeRuntime; bridge: IframeRuntimeBridge } {
  const bridge = createIframeRuntimeBridge(options);
  return { bridge, runtime: createBridgeRuntime({ bridge, note: options.note }) };
}
