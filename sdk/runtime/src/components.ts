import {waitForCommand, type CommandsClient, type ResourcesClient} from './resources';
import { createIframeRuntimeBridge } from "./bridge";
import type { IframeRuntimeBridge } from "./bridge";

export type RuntimeOwner =
  | { kind: "note"; noteId: string }
  | { kind: "workbench-component"; componentId: string };
export interface ComponentScene {
  desktopId?: string;
  /** Rectangles and the bottom-right self anchor use canvas world coordinates. */
  self: {x: number; y: number; width: number; height: number};
  viewport: {x: number; y: number; width: number; height: number};
  scale: number;
  notes: {id: string; title: string; x: number; y: number; width: number; height: number}[];
}
export interface WorkbenchContext {
  desktopId?: string;
  visible: boolean;
  busy: boolean;
  lastActivity: number;
  clientId: string;
  /** Host supports bounded animated moves. */
  animatedMovement?: boolean;
  /** Canvas iframe may extend past the component anchor. */
  surfaceInsets?: boolean;
  /** Host owns archive confirmation, persistence and restoration. */
  hostArchive?: boolean;
  scene?: ComponentScene;
  /** Component-owned transient presentation facts, carried by the framework lease. */
  data?: Record<string, import("./types").JsonValue>;
}
export interface ComponentView {
  id: string;
  title: string;
  version: string;
  source: string;
  placement: {
    /** Canvas positions use world coordinates for the component’s bottom-right anchor. */
    space?: "screen" | "canvas";
    corner: "bottom-right" | "bottom-left";
    width: number;
    height: number;
    x?: number;
    y?: number;
  };
  enabled: boolean;
}
export interface ComponentChange {
  changes: readonly {
    key: string;
    table: string;
    current?: { value: any };
    previous?: { value: any };
  }[];
}
export interface ComponentBackend {
  /** Framework view lease; business metadata is optional and never a query result. */
  onPresence?(context: WorkbenchContext): void;
  queries?: Record<string, (input: Record<string, any>) => unknown | Promise<unknown>>;
  invoke(
    method: string,
    input: Record<string, any>,
    caller?: { kind: string },
    command?: {executionId:string;signal:AbortSignal;progress(value:import('./types').JsonValue):Promise<void>},
  ): unknown | Promise<unknown>;
  context?(sessionId: string): string;
  close(): void | Promise<void>;
}
/** Bound to one instance by the host. No mutable Workbench/native/CoreStore access. */
export interface ComponentFailure {
  id: string;
  sessionId: string;
  executionId?: string;
  noteId?: string;
  title: string;
  status: string;
  at: number;
  error?: string;
}
export interface ComponentActivitySnapshot {
  notifications: {id: string; title: string; body: string; at: number; resolved: boolean; unread?: boolean; sourceNoteId?: string; sourceExecutionId?: string; sourceScheduleId?: string}[];
  failures: ComponentFailure[];
  /** Current session/run facts, not a claim that the user's goal is complete. */
  tasks?: ComponentTaskActivity[];
}
export interface ComponentTaskActivity {
  sessionId: string;
  title: string;
  status: string;
  at: number;
  revision: string;
  executionId?: string;
  parentSessionId?: string;
  parentExecutionId?: string;
  noteId?: string;
  desktopId?: string;
  seenReplyAt?: number;
  lastReplyAt?: number;
  summary?: string;
  error?: string;
  scope: 'reply' | 'execution' | 'subtask';
}
export interface ComponentBackendContext {
  /** Host-tracked, shallow reactive fields for transient execution and presentation facts. */
  reactive<T extends object>(initial: T): T;
  readonly owner: Extract<RuntimeOwner, { kind: "workbench-component" }>;
  readonly dataRoot: string;
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
  activity: {
    report(input: WorkbenchContext): void;
    current(): (WorkbenchContext & { enteredAt: number }) | undefined;
  };
  state: {
    read<T>(key: string): Promise<T | undefined>;
    write<T>(key: string, value: T): Promise<void>;
    update<T>(key: string, update: (current: T | undefined) => T): Promise<T>;
  };
  events: {
    subscribe(
      resource: "notes" | "states" | "executions" | "notifications" | "sessions",
      listener: (event: ComponentChange) => void,
    ): () => void;
  };
  notes: {
    lookup(
      desktopId?: string,
    ): Promise<{ id: string; name: string; purpose?: string }[]>;
    exists(id: string): Promise<boolean>;
  };
  notifications: { read(id: string): Promise<any> };
  /** Read-only activity metadata. Present on hosts with runtime 0.1.3 support. */
  activityFeed?: {
    snapshot(): Promise<ComponentActivitySnapshot>;
    readFailure(id: string): Promise<ComponentFailure | undefined>;
  };
  memory: {
    document(name: string, shared?: boolean): string;
  };
  agent: {
    ensureSession(key: string, title: string): Promise<string>;
    exists(id: string): Promise<boolean>;
    models(): Promise<
      import("@deepseek-ai/dsh-api-session-controller/types").ModelCatalog
    >;
    selectModel(
      id: string,
      selection: { provider: string; model: string; reasoningEffort?: string },
    ): Promise<unknown>;
    send(
      id: string,
      content: string,
      proactive: boolean,
    ): Promise<{ runId: string }>;
    result(runId: string): Promise<{ status: string; result?: unknown }>;
    stop(runId: string): Promise<unknown>;
  };
  layout: {
    latest(desktopId: string, applied?: boolean): Promise<LayoutPlan | null>;
    preview(
      desktopId: string,
      topics?: { name: string; noteIds: string[] }[],
    ): Promise<LayoutPlan>;
    apply(desktopId: string, planId: string): Promise<LayoutPlan>;
    undo(desktopId: string, planId: string): Promise<LayoutPlan>;
  };
}
export interface WorkbenchComponentDefinition {
  /** Qualified stable id: plugin/type. */
  id: string;
  title: string;
  version: string;
  sdkVersion: 1;
  view: { entry: string; assetsRoot: string };
  placement: {
    /** Canvas positions use world coordinates for the component’s bottom-right anchor. */
    space?: "screen" | "canvas";
    corner: "bottom-right" | "bottom-left";
    width: number;
    height: number;
  };
  activity: "while-visible";
  setup(
    ctx: ComponentBackendContext,
  ): Promise<ComponentBackend> | ComponentBackend;
}
export interface WorkbenchComponentsHost {
  register(
    definition: WorkbenchComponentDefinition,
  ): Promise<() => Promise<void>>;
}
export interface WorkbenchComponentClient {
  resources: ResourcesClient;
  commands: CommandsClient;
  activity: { update(value: {busy?:boolean;data?:Record<string, import("./types").JsonValue>}):Promise<void> };
  request<T = unknown>(
    method: string,
    input?: Record<string, unknown>,
  ): Promise<T>;
  context(): Promise<WorkbenchContext>;
  subscribeContext(listener: (context: WorkbenchContext) => void): Promise<() => void>;
  resize(width: number, height: number, inset?: {right: number; bottom: number}): Promise<void>;
  /** Screen-pixel delta. Animated moves stay in view; a new move cancels the previous one. */
  moveBy(x: number, y: number, durationMs?: number): Promise<void>;
  flush(): Promise<void>;
  refresh(): Promise<void>;
  openNote(id: string): Promise<void>;
  openSession(id: string): Promise<void>;
  /** Open the host's shared archive confirmation for this component. */
  archive(): Promise<void>;
  dispose(): void;
}

/** Uses the existing source/token-checked iframe bridge. Host token never enters the iframe. */
export function createWorkbenchComponentClient(
  bridge?: IframeRuntimeBridge,
): WorkbenchComponentClient {
  const params = new URLSearchParams(window.location.search);
  const channel =
    bridge ??
    createIframeRuntimeBridge({
      parent: window.parent,
      self: window,
      parentSource: window.parent,
      token: params.get("token") ?? "",
      parentOrigin: params.get("origin") ?? undefined,
    });
  const resources:ResourcesClient={
    retain:async resource=>{
      if(!resource.retentionId)return()=>{};
      const retentionId=resource.retentionId;
      try { await channel.request('resources.retain',{resource:{...resource,displayContract:1,retentionId},displayContract:1} as any); }
      catch(error){if(error instanceof Error&&error.name==='TimeoutError')void channel.request('resources.release',{retentionId}).catch(()=>{});throw error;}
      let released=false;
      return()=>{if(released)return;released=true;return channel.request<void>('resources.release',{retentionId});};
    },
    read:resource=>channel.request('resources.read',{resource:{...resource,displayContract:1},displayContract:1} as any),
    revalidate:resource=>channel.request('resources.revalidate',{resource:{...resource,displayContract:1},displayContract:1} as any),
    subscribe:(resource,listener)=>channel.subscribeResource({...resource,displayContract:1},listener),
  };
  const commands:CommandsClient={
    invoke:(name,input=null,options)=>channel.request('commands.invoke',{name,input,requestId:options?.requestId??crypto.randomUUID()},{signal:options?.signal}),
    cancel:executionId=>channel.request('commands.cancel',{executionId}),
  };
  return {
    activity: {update:value=>channel.request('component.presence',value as any)},
    resources,commands,
    request:async<T>(method:string,input:Record<string,unknown>={})=>waitForCommand<T>(resources,await commands.invoke(method,input as any)),
    context: () => channel.request("component.context"),
    subscribeContext: listener => resources.subscribe({ name: 'context', input: {} }, snapshot => {
      if (snapshot.data) listener(snapshot.data as unknown as WorkbenchContext);
    }),
    resize: (width, height, inset) =>
      channel.request("presentation.resize", { width, height, ...(inset ? {inset} : {}) }),
    moveBy: (x, y, durationMs) => channel.request("presentation.move", { x, y, ...(durationMs === undefined ? {} : {durationMs}) }),
    flush: () => channel.request("presentation.flush"),
    refresh: () => channel.request("presentation.refresh"),
    openNote: (id) => channel.request("presentation.note", { id }),
    openSession: (id) => channel.request("presentation.session", { id }),
    archive: () => channel.request("presentation.archive"),
    dispose: () => channel.dispose(),
  };
}

export interface LayoutItem {
  table: "canvas_layouts" | "canvas_groups";
  id: string;
  name: string;
  before: Record<string, any> | null;
  after: Record<string, any>;
  revision: string | null;
  writtenRevision?: string;
  restored?: boolean;
}
export interface LayoutPlan {
  id: string;
  desktopId: string;
  at: number;
  status:
    | "preview"
    | "applying"
    | "applied"
    | "reverting"
    | "reverted"
    | "conflict";
  items: LayoutItem[];
  error?: string;
}
