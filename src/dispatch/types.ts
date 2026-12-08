import type { RpcInput, RpcMethod, RpcOutput } from '../rpc-methods';
import type { Caller } from '../application/contracts';

/** Domain/application capabilities used by built-in handlers. No composition-root dependency. */
export interface DispatchServices {
  readonly modelSwitches?: Pick<import('../application/session-model-switch').SessionModelSwitch, 'choose'>
    & Partial<Pick<import('../application/session-model-switch').SessionModelSwitch, 'switchForSend' | 'requiresHandoff'>>;
  readonly inputs: Pick<import('../session-inputs').SessionInputs, 'request' | 'submit' | 'cancel' | 'list'>;
  readonly suggestions: import('../suggestions').Suggestions;
  readonly sessionEvents: Pick<import('../session-event-watch').SessionEventWatch, 'watch' | 'unwatch'>;
  readonly agentTriggers: import('../agent-triggers').AgentTriggers;
  readonly objects: import('../worka-objects').WorkaObjects;
  readonly objectAgents: import('../object-agents').ObjectAgents;
  readonly noteSharing: Pick<import('../remote-access/note-sharing').NoteSharing,'inspect'|'create'|'update'|'disable'|'rotate'>;
  readonly remoteConfiguration: {status():Promise<import('../remote-access/configuration').RemoteConfigurationState>;set(origin:string|null):Promise<import('../remote-access/configuration').RemoteConfigurationState>};
  readonly remoteConnection: {
    status(): import('../remote-access/connection').ConnectionState | {phase:'not-configured'};
    connect(): Promise<import('../remote-access/connection').ConnectionState>;
    disconnect(): Promise<{accepted:true}>;
  };
  readonly remoteOwnerConnection: DispatchServices['remoteConnection'];
  readonly mobileAccess: {
    status(): Promise<{available:boolean;bindings:import('../mobile-access/contracts').MobileBinding[]}>;
    approve(bindingId:string,noteId:string,restoreDeviceId?:string): Promise<import('../mobile-access/contracts').MobileBinding>;
    disable(bindingId:string): Promise<{accepted:true}>;
    revokeCleanup(requestId:string): Promise<{accepted:true}>;
  };
  readonly remoteAccess: Pick<import('../remote-access/authority').RemoteAccessAuthority,
    'status' | 'beginPairing' | 'approveDevice' | 'revokeDevice'>;
  readonly referenceSubmissions: import('../application/reference-submission').ReferenceSubmissionService;
  readonly conversationReferences: import('../application/conversation-references').ConversationReferences;
  readonly recordMessages: Pick<import('../record-messages').RecordMessages, 'listAnnotations'>;
  readonly recordResolver: Pick<import('../record-resolver').RecordResolver,'resolve'>;
  readonly sessionReferences?: { lookup(references: string[]): { sessionId: string; matchedCount: number; firstAt: number }[] };
  readonly decisions: import('../decision-settings').DecisionSettings;
  readonly core: import('../core/store').CoreStore;
  readonly native: import('../harness').HarnessAdapter;
  readonly guidancePath: (name: import('../release-guidance').GuidanceName) => string | undefined;
  readonly initializationGuidance?: () => string | undefined;
  readonly dataRoot: string;
  readonly workspaceRoot: string;
  readonly actionReviews: import('../action-review').ActionReviewRegistry;
  readonly commands: import('../resources/commands').CommandRegistry;
  readonly components: import('../components/registry').WorkbenchComponents;
  readonly contracts: import('../note-contract').NoteContracts;
  readonly desktopTemplates: import('../desktop-template').DesktopTemplates;
  readonly desktops: import('../desktops').Desktops;
  readonly extensions: import('../extensions').Extensions;
  readonly providerDependencies?: Pick<import('../provider-dependencies').ProviderDependencies, 'release'>;
  readonly narrator: import('../run-narrator').RunNarrator;
  readonly notePorts: import('../note-ports').NotePorts;
  readonly noteFiles: import('../note-files').NoteFileHost;
  readonly noteLinks: Pick<import('../note-links').NoteLinks, 'list'>;
  readonly proposals: import('../proposals').ProposalService;
  readonly resources: import('../resources/registry').ResourceRegistry;
  readonly skillActivity: import('../skill-connection-activity').SkillConnectionActivity;
  readonly skillBindings: import('../skill-connection-bindings').SkillConnectionBindings;
  readonly skillCalls: import('../skill-connection-calls').SkillConnectionCalls;
  readonly skillConnections: import('../skill-connection-model').SkillConnectionRegistry;
  readonly skillLifecycle: import('../skill-connection-lifecycle').SkillConnectionLifecycle;
  readonly skillSources: import('../skill-connection-source').SkillConnectionSources;
  readonly skillCoordinator: Pick<import('../skill-connection-coordinator').SkillConnectionCoordinator, 'archive' | 'restore' | 'resetSession' | 'setEnabled' | 'open' | 'process'>;
  readonly market: import('../market/service').NoteMarket;
  readonly marketPublisher: import('../market/publisher').MarketPublisher;
  readonly updates: import('../updates/service').Updates;
  readonly engine?: import('../application/contracts').CodeEngine;
  readonly previews?: import('../preview').PreviewManager;
  readonly scheduler?: import('../core/scheduler').ScheduleEngine;
  readonly daydream?: import('../memory-daydream').MemoryDaydream;
  readonly attention?: import('../home-attention').HomeAttention;
  readonly replay?: boolean;
  readonly sessionIds: Set<string>;
  readonly work: Map<string, Promise<unknown>>;
  readonly childViews: import('../application/sessions').SessionApplication['childViews'];
  readonly createNote: import('../note-create').CreateNote;
  readonly discover: import('../application/queries').WorkbenchQueries['discover'];
  readonly infer: import('../inference').Inference['run'];
  readonly note: import('../application/queries').WorkbenchQueries['note'];
  readonly noteView: import('../application/queries').WorkbenchQueries['noteView'];
  readonly prepare: import('../application/sessions').SessionApplication['prepare'];
  readonly ensureHome: import('../application/sessions').SessionApplication['ensureHome'];
  readonly moveSessionNote: import('../application/sessions').SessionApplication['moveNote'];
  readonly reconcile: import('../application/sessions').SessionApplication['reconcile'];
  readonly requireEngine: () => import('../application/contracts').CodeEngine;
  readonly runView: import('../application/queries').WorkbenchQueries['runView'];
  readonly activeExecutionsByNote: import('../application/queries').WorkbenchQueries['activeExecutionsByNote'];
  readonly send: import('../application/sessions').SessionApplication['send'];
  readonly sessionView: import('../application/queries').WorkbenchQueries['sessionView'];
  readonly snapshot: import('../application/queries').WorkbenchQueries['snapshot'];
  readonly stopRun: import('../application/sessions').SessionApplication['stopRun'];
  readonly stopSession?: import('../application/sessions').SessionApplication['stopSession'];
  readonly recoverRun: import('../application/sessions').SessionApplication['recover'];
  readonly dispatch: (method: string, input: Record<string, unknown>, caller?: Caller, signal?: AbortSignal) => Promise<unknown>;
}

export interface DispatchContext {
  readonly service: DispatchServices;
  readonly caller: Caller;
  readonly signal?: AbortSignal;
}
/** The parser and handler share this exact per-method input type. */
export type DispatchRequest<M extends RpcMethod> = DispatchContext & { readonly input: RpcInput<M> };
export type DispatchHandler<M extends RpcMethod> = (request: DispatchRequest<M>) => RpcOutput<M> | Promise<RpcOutput<M>>;
export type RoutedMethod = Exclude<RpcMethod, `resources.${string}` | 'extension.invoke'>;
export type DispatchHandlers = { [M in RoutedMethod]?: DispatchHandler<M> };
/** Only the transport edge accepts unknown data. Every registered route parses it before invocation. */
export type DispatchRoute = (request: DispatchContext & { readonly input: unknown }) => unknown | Promise<unknown>;
