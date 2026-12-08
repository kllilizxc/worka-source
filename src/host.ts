export {OperationRejectedError} from '@dsh-workbench/runtime/internal';
/** Public host contract for trusted DSH extensions. Business adapters live in their packages. */
export type { CoreStore } from './core/store';
export type { Workbench } from './service';
export type { RecordCollection, RecordCollectionScope, RecordCollectionQuery } from './core/record-collection';
export { RecordBudgetError, RECORD_PAGE_BYTES, RECORD_VALUE_BYTES, RECORD_PAGE_ROWS } from './core/record-budget';
export type { Caller, ProviderCaller } from './application/contracts';
export type { Extension, ExtensionContentExportInput, ExtensionContentImportInput, NoteContextBinding } from './extensions';
export type * from './runtime/types';
export type { WeChatBootstrapDiagnostic, WeChatBootstrapFailureType, WeChatBootstrapProgress, WeChatBootstrapReasonCode, WeChatBootstrapRequest, WeChatBootstrapSpawner } from './runtime/wechat-runtime-bootstrap';
/** Narrow capabilities used by the current bundled providers. */
export interface WorkaBackendApp {
  readonly recordResolver: Pick<import('./record-resolver').RecordResolver,'resolve'>;
  readonly dataRoot: string;
  readonly workspaceRoot: string;
  dispatch: import('./application/contracts').ApplicationDispatch;
  note: import('./application/queries').WorkbenchQueries['note'];
  send: import('./application/sessions').SessionApplication['send'];
  infer(input: import('./inference').InferenceInput, caller: import('./application/contracts').Caller): ReturnType<import('./inference').Inference['run']>;
  stopRun: import('./application/sessions').SessionApplication['stopRun'];
  readonly synchronizers: Pick<import('./resources/synchronizers').Synchronizers, 'refresh'>;
  /** Bind one logical owner/collection to its existing records key prefix.
   * Rebinding that logical namespace to a different prefix is rejected.
   */
  records(scope: import('./core/record-collection').RecordCollectionScope): import('./core/record-collection').RecordCollection;
  readonly core: Pick<import('./core/store').CoreStore,
    'subscribe' | 'archiveNote' | 'getLayout' | 'setLayout' | 'notesForState' | 'getSession' | 'deleteRecord' | 'readProjected' | 'desktopRunnable' | 'readRecord' | 'writeRecord' | 'updateRecord' |
    'getNote' | 'listNotes' | 'updateNote' | 'updateNoteState' | 'patchNoteState' |
    'updateSession' | 'getExecution' | 'listSchedules' | 'pauseSchedule' |
    'listNotificationProjected' | 'listNotifications' | 'getNotification' | 'resolveNotification' | 'archiveNotification' | 'clearNotification' | 'upsertNotification'>;
  readonly skillConnections: Pick<import('./skill-connection-model').SkillConnectionRegistry, 'get' | 'list'>;
  readonly skillBindings: Pick<import('./skill-connection-bindings').SkillConnectionBindings, 'forNote'>;
  publishNodeEvent: import('./application/node-events').NodeEvents['publishNodeEvent'];
  requireEngine(): Pick<import('./application/contracts').CodeEngine, 'invoke' | 'query' | 'save' | 'activate' | 'activateOfficial' | 'stop'>;
}
export interface WorkaExtensionHost {
  readonly dataRoot: string;
  /** Host-owned one-shot installer for the pinned WeChat runtime. It derives
   * both writable locations from dataRoot and keeps the child sandboxed. */
  readonly wechatRuntime: {
    install(input: { runtimeDirectory: string; keyConfig: string; archive?: string; url?: string; signal: AbortSignal }): Promise<void>;
    /** Fixed read-only host probe for UID/path checks; exposes no arbitrary command execution. */
    inspectProcesses(signal: AbortSignal): Promise<import('./runtime/wechat-process-inspector').WeChatProcessRecord[]>;
    /** Fixed wxkey bootstrap runner; command and writable root are host-derived. */
    readonly bootstrapHome: string;
    bootstrap(input: import('./runtime/wechat-runtime-bootstrap').WeChatBootstrapRequest): Promise<import('./runtime/types').ManagedProcess>;
  };
  /** Existing host credential store; trusted providers receive references, never a second store. */
  readonly credentials?: {
    describe(ref: string): Promise<{ configured: boolean }>;
    resolve(ref: string): Promise<string>;
  };
  readonly notePorts: import('./note-ports').NotePortRegistrations;
  readonly skillRecipes: Pick<import('./skill-connection-recipe-registry').SkillConnectionRecipeRegistry, 'register'>;
  readonly sessions: Pick<import('./harness').HarnessAdapter, 'rename' | 'ensureContext'>;
  readonly previewProcesses?: Pick<import('./preview').PreviewManager, 'list' | 'start' | 'stop' | 'remove' | 'watch' | 'runCommand'>;
  registered(): readonly string[];
  readonly media?: Pick<import('./media-capabilities').MediaCapabilities, 'register' | 'issue'>;
  readonly actionReviews: Pick<import('./action-review').ActionReviewRegistry, 'register'>;
  readonly nativeMobile?: Pick<import('./mobile-access/registry').NativeMobileRegistry, 'register'>;
  /** Bound host capabilities used by provider implementations. */
  readonly app: WorkaBackendApp;
  components: import('@dsh-workbench/runtime/internal').WorkbenchComponentsHost & Pick<import('./components/registry').WorkbenchComponents, 'memoryDocuments'>;
  runtime: import('./runtime/types').RuntimeHost;
  register(name: string, provider: import('./extensions').Extension): Promise<() => Promise<void>>;
}

export type { ResourceDefinition, ResourceQuery, ResourceContext, ResourceRequest, ResourceSnapshot, ResourceValue } from "./resources/types";

export type { SynchronizerDefinition } from './resources/synchronizers';
export type { CommandDefinition, CommandContext, CommandReconciliation } from './resources/commands';
export type { ProviderInitializer } from './extensions';
/** Lets a provider prepare one connection once for every note that needs it. */
export { SharedWork } from './shared-work';

/** Domain protocols. Provider code owns business state; the host owns admission and receipts. */
export type { NotePortRegistrations } from './note-ports';
export type { TaskProvider } from './domain-ports/tasks';
export type { SessionTaskUnblock } from './session-notification-policy';
export type { SessionLifecycleSubscriber } from './domain-ports/session-lifecycle';
export type { ProposalReader, ProposalProjector, ProposalProvider } from './domain-ports/proposals';
export type { PreviewWorkflow, PreviewWorkflowContext } from './domain-ports/preview-workflow';
export type { MemoryReader } from './domain-ports/memory-reader';
export type { InitialStateProjector } from './domain-ports/initial-state';
export { RegistrationScope } from './lifecycle/registrations';
export type * from './mobile-access/contracts';

/** Narrow owner-device desktop metadata adapter; mount only within the existing
 * native gateway's authenticated, revocable owner admission. */
export { dispatchOwnerDesktop, withOwnerDesktop, ownerDesktopRoute, OwnerDesktopInputError, OwnerDesktopAccessError } from './mobile-access/owner-desktops';
export type { OwnerDesktopPorts, OwnerDesktopAuthority } from './mobile-access/owner-desktops';
export { OWNER_DESKTOP_PROTOCOL_VERSION, OWNER_DESKTOP_ROUTES } from './owner-desktop-contract';
export type {
  NoteWidgetInput,
  OwnerDesktopCatalog,
  OwnerDesktopCreated,
  OwnerDesktopEntry,
  OwnerNoteWidgetSnapshot,
  OwnerNotificationCatalog,
  OwnerPendingNotification,
  OwnerWidgetIcon,
  OwnerWidgetNoteCatalog,
  OwnerWidgetNoteEntry,
  OwnerWidgetNoteItem,
  OwnerWidgetPicture,
} from './owner-desktop-contract';
