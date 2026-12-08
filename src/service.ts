import { authorizeEffect, externalRpcProposal } from './external-actions';
import { resolveAvailableRoleModel, resolveRoleModel } from './model-preferences';
import { connectionModelBackend, rememberConnectionModelDefault, resolveConnectionModel, resolveConnectionRunModel } from './connection-model-settings';
import { usageHistory } from './usage-history';
import type { UsageExportProgress, UsageHistoryOptions } from './usage-history-contract';
import { admitUsageFrontendEvent } from './usage-history-frontend';
import { CloudAdmission } from './cloud-quiescence';
import { SessionEventWatch } from './session-event-watch';
import { WorkaObjects } from './worka-objects';
import { AgentTriggers } from './agent-triggers';
import { activeHomeDesktop } from './home-settings';
import * as releaseGuidance from './release-guidance';
import { ObjectAgents } from './object-agents';
import { connectionAgentGrant } from './agent-grants';
import { connectionNotebookKey, objectNotebookReceivedKey } from './home-notebook';
import { connectionSession, resetConnectionSession } from './skill-connection-session';
import { DefaultWorkFollowUp } from './default-work-follow-up';
import { RecordFollowUps } from './record-follow-up';
import { bundledMarketSettings } from './market/settings';
import {GitHubRepositories, desktopGitHubHosts} from './github-repository';
import { ProviderDependencies } from './provider-dependencies';
import { RecordMessages } from './record-messages';
import { ReferenceSubmissionService } from './application/reference-submission';
import { NotePorts } from './note-ports';
import { noteFilesHost, type NoteFileHost } from './note-files';
import { SkillConnectionRecipeRegistry } from './skill-connection-recipe-registry';
import { ActionReviewRegistry } from "./action-review";
import { NoteMarket } from './market/service';
import { MarketPublisher } from './market/publisher';
import { initializeNote } from './dispatch/notes';
import { Updates } from './updates/service';
import { updatesCapabilities } from './updates/capabilities';
import { NoteContracts } from './note-contract';
import { isIdempotentNoteAction } from './note-capabilities';
import { NoteLinks } from './note-links';
import { RecordResolver } from './record-resolver';
import { resolveNoteRecordTarget } from './record-session-lookup';
import { SkillConnectionRegistry } from './skill-connection-model';
import { SkillConnectionCalls } from './skill-connection-calls';
import { SkillConnectionInbox } from './skill-connection-inbox';
import { SkillConnectionSources } from './skill-connection-source';
import { SkillConnectionCoordinator } from './skill-connection-coordinator';
import { skillConnectionHost, type SkillConnectionSessionCapabilities } from './skill-connection-host';
import { SkillConnectionActivity } from './skill-connection-activity';
import { SkillConnectionLifecycle } from './skill-connection-lifecycle';
import { SkillConnectionBindings } from './skill-connection-bindings';
import { SkillEventJournal } from './skill-events';
import { Synchronizers } from './resources/synchronizers';
import { CommandRegistry } from './resources/commands';
import { continueInitialization, providerInitializationCommand } from './note-provider-initialization';
import { ResourceRegistry } from './resources/registry';
import { DurableResourceSnapshots } from './resources/durable-cache';
import { SessionInputs } from './session-inputs';
import { resolveHomeReplyContext } from './home-reply-context';
import { registerWorkbenchResources } from './resources/builtins';
import { Inference, complete } from './inference';
import { StatelessNanoTurns } from './nano-turn';
import { DecisionSettings } from './decision-settings';
import { WorkbenchComponents } from './components/registry';
import { WorkbenchLayout } from './components/layout';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResourceNote } from './resources/types';
import type { ScheduleEngine } from './core/scheduler';
import { CoreStore } from './core/store';
import { RemoteAccessAuthority } from './remote-access/authority';
import { NativeMobileRegistry } from './mobile-access/registry';
import { remoteAccessRepository } from './remote-access/core-repository';
import { ConversationReferences } from './application/conversation-references';
import { referenceCaptureValidator } from './application/reference-capture';
import { ReferenceImages } from './reference-images';
import { VisitorContext } from './remote-access/visitor-context';
import { NoteSharing } from './remote-access/note-sharing';
import type { RemoteConnection } from './remote-access/connection';
import type { JsonValue } from './core/types';
import { createNote } from './note-create';
import { discardHiddenImport } from './note-creation-operation';
import { DesktopTemplates, resolveDesktopInitialState } from './desktop-template';
import { DesktopExtensions } from './desktop-extensions';
import { Desktops } from './desktops';
import { Extensions } from './extensions';
import { HarnessAdapter } from './harness';
import { PreviewManager } from './preview';
import { ProposalService } from './proposals';
import { clean, errorMessage, isObject, text } from './service-helpers';

import { Suggestions } from './suggestions';
import { RunNarrator } from './run-narrator';
import { SlowWriteReporter } from './slow-writes';
import { PerfJankLog } from './perf-jank';

import { withRuntimeSlots, type RuntimeSlots } from './application/runtime-slots';
import { findSessionReferences } from './session-reference-lookup';
import { injectSessionReferences } from './session-reference-injection';
import { NOTE_RUNTIME_SCOPE, capabilities, ownCapabilities } from './application/capabilities';
import { SessionApplication } from './application/sessions';
import { WorkbenchQueries } from './application/queries';
import { NodeEvents } from './application/node-events';
import { WorkbenchDispatch } from './application/dispatch';
import { WorkbenchRecovery } from './application/recovery';
import { ProviderHealth, providerRouteHeld } from './provider-health';
import type { Caller, CodeEngine } from './application/contracts';

/** Composition root. Application behavior lives in independently scoped use cases. */
export class Workbench {
  exportUsageHistory(options: UsageHistoryOptions, signal: AbortSignal, onProgress?: (progress: UsageExportProgress) => void) {
    return usageHistory(this.core, this.native, options, signal, onProgress);
  }
  recordUsageEvent(input: unknown, remote: boolean) {
    return admitUsageFrontendEvent(this.core, input, remote);
  }
  recordPerfJank(input: unknown, remote: boolean) {
    return this.perfJank.record(input, remote);
  }
  private readonly perfJank: PerfJankLog;
  readonly cloudAdmission = new CloudAdmission();
  readonly inputs: SessionInputs;
  readonly nativeMobile = new NativeMobileRegistry();
  readonly remoteAccess: RemoteAccessAuthority;
  readonly noteSharing: NoteSharing;
  remoteConfiguration?: Pick<import('./remote-access/share-configuration').ShareConfiguration<import('./remote-access/configuration').RemoteConnectionGroup>,'status'|'set'>;
  remoteConnection?: RemoteConnection;
  remoteOwnerConnection?: RemoteConnection;
  readonly recordMessages: RecordMessages;
  readonly referenceSubmissions: ReferenceSubmissionService;
  readonly conversationReferences: ConversationReferences;
  readonly referenceImages: ReferenceImages;
  readonly updates: Updates;
  readonly market: NoteMarket;
  readonly marketPublisher: MarketPublisher;
  readonly contracts: NoteContracts;
  readonly noteLinks: NoteLinks;
  readonly recordResolver: RecordResolver;
  readonly recordFollowUps: RecordFollowUps;
  readonly defaultFollowUp: DefaultWorkFollowUp;
  readonly skillConnections: SkillConnectionRegistry;
  readonly skillEvents: SkillEventJournal;
  readonly sessionEvents: SessionEventWatch;
  readonly skillCalls: SkillConnectionCalls;
  readonly skillInbox: SkillConnectionInbox;
  readonly skillSources: SkillConnectionSources;
  readonly skillCoordinator: SkillConnectionCoordinator;
  readonly providerHealth: ProviderHealth;
  sessionReferences?: import('./dispatch/types').DispatchServices['sessionReferences'];
  readonly skillActivity: SkillConnectionActivity;
  readonly skillLifecycle: SkillConnectionLifecycle;
  readonly skillBindings: SkillConnectionBindings;
  readonly extensions = new Extensions();
  readonly resources: ResourceRegistry;
  readonly synchronizers: Synchronizers;
  readonly commands: CommandRegistry;
  readonly components: WorkbenchComponents;
  readonly workbenchLayout: WorkbenchLayout;
  readonly proposals: ProposalService;
  readonly sessionIds: SessionApplication['sessionIds'];
  readonly inference: Inference;
  readonly decisions: DecisionSettings;
  readonly nanoTurns: StatelessNanoTurns;
  readonly suggestions: Suggestions;
  infer: (input: import('./inference').InferenceInput, caller: Caller) => ReturnType<Inference['run']>;
  readonly work: SessionApplication['work'];
  readonly actionReviews = new ActionReviewRegistry();
  get engine(): CodeEngine | undefined { return this.runtime.engine; }
  set engine(value: CodeEngine | undefined) { this.runtime.engine = value; }
  get previews(): PreviewManager | undefined { return this.runtime.previews; }
  set previews(value: PreviewManager | undefined) { this.runtime.previews = value; }
  get scheduler(): ScheduleEngine | undefined { return this.runtime.scheduler; }
  set scheduler(value: ScheduleEngine | undefined) { this.runtime.scheduler = value; }
  readonly desktops: Desktops;
  readonly desktopTemplates: DesktopTemplates;
  readonly desktopExtensions?: DesktopExtensions;
  readonly providerDependencies?: ProviderDependencies;
  readonly notePorts = new NotePorts();
  readonly noteFiles: NoteFileHost;
  readonly skillRecipes = new SkillConnectionRecipeRegistry();
  /** The one writer of run narration and run-derived notifications. */
  readonly narrator: RunNarrator;
  /** Names records that grew large enough to block the main thread; the plugin routes store reports here. */
  readonly slowWrites: SlowWriteReporter;
  /** Memory organization; set by the plugin once file memory is ready. */
  get daydream(): import('./memory-daydream').MemoryDaydream | undefined { return this.runtime.daydream; }
  set daydream(value: import('./memory-daydream').MemoryDaydream | undefined) { this.runtime.daydream = value; }
  get attention() { return this.runtime.attention; }
  set attention(value: RuntimeSlots['attention']) { this.runtime.attention = value; }
  /** Replay copy (`WORKA_REPLAY=1`): actions are trial runs and no background work starts. */
  private readonly runtime: RuntimeSlots = { replay: false };
  get replay() { return this.runtime.replay; }
  set replay(value: boolean) { this.runtime.replay = value; }
  readonly sessions: SessionApplication;
  get modelSwitches() { return this.runtime.modelSwitches; }
  set modelSwitches(value: RuntimeSlots['modelSwitches']) { this.runtime.modelSwitches = value; }
  readonly objects: WorkaObjects;
  readonly objectAgents: ObjectAgents;
  readonly agentTriggers: AgentTriggers;
  readonly queries: WorkbenchQueries;
  readonly events: NodeEvents;
  readonly dispatcher: WorkbenchDispatch;
  readonly recovery: WorkbenchRecovery;
  prepare: SessionApplication['prepare'];
  send: SessionApplication['send'];
  runAgent: SessionApplication['run'];
  reconcile: SessionApplication['reconcile'];
  stopRun: SessionApplication['stopRun'];
  stopSession: SessionApplication['stopSession'];
  recoverRun: SessionApplication['recover'];
  childViews: SessionApplication['childViews'];
  note: WorkbenchQueries['note'];
  noteView: WorkbenchQueries['noteView'];
  runView: WorkbenchQueries['runView'];
  activeExecutionsByNote: WorkbenchQueries['activeExecutionsByNote'];
  sessionView: WorkbenchQueries['sessionView'];
  snapshot: WorkbenchQueries['snapshot'];
  discover: WorkbenchQueries['discover'];
  readonly publishNodeEvent: NodeEvents['publishNodeEvent'];
  dispatch: WorkbenchDispatch['dispatch'];
  dispatchCommitted: WorkbenchDispatch['dispatchCommitted'];
  readonly initialize: WorkbenchRecovery['initialize'];
  constructor(readonly core: CoreStore, readonly native: HarnessAdapter, readonly dataRoot: string, readonly workspaceRoot: string, options: { desktopSourcesRoot?: string; bunPath?: string; developmentMarket?: { market: import('./market/settings').MarketSettings; hosts: import('./github-repository').GitHubHost[] } } = {}) {
    this.perfJank = new PerfJankLog(dataRoot);
    this.extensions.bindExternalAuthorizer((noteId, caller, extension, method, input) => authorizeEffect(core, noteId, caller, {proposal:externalRpcProposal(noteId,'extension.invoke',{extension,method,input},method)}));
    this.providerHealth = new ProviderHealth(core);
    this.inputs = new SessionInputs({core, workspaceRoot,
      admit: (sessionId, operation) => native.sessionSwitches ? native.sessionSwitches.admitExisting(sessionId, operation) : operation(), credentials: {
      describe: ref => native.describeCredential(ref), set: (ref, value) => native.setCredential(ref, value),
    }, resume: (sessionId, content, requestId, prerequisiteParent) => this.send({sessionId, content, requestId}, {kind:'user',...(prerequisiteParent ? {prerequisiteParent} : {})})});
    this.agentTriggers = new AgentTriggers(core);
    const runtime = this.runtime;
    const marketSettings = () => options.developmentMarket ? Promise.resolve(options.developmentMarket.market) : bundledMarketSettings();
    const githubHosts = () => options.developmentMarket ? Promise.resolve(options.developmentMarket.hosts) : desktopGitHubHosts();
    const repositories = new GitHubRepositories({hosts: githubHosts, credentials: {
      resolve: ref => native.resolveCredential(ref), set: (ref, value) => native.setCredential(ref, value),
    }});
    this.providerDependencies = new ProviderDependencies({
      dataRoot, packageRoot: resolve(import.meta.dirname, '..'), checkout: repositories.checkout,
      installed: () => native.installedPlugins?.(dataRoot) ?? Promise.resolve([]),
      managed: () => native.managedPlugins?.(dataRoot) ?? Promise.resolve([]),
      install: (input, signal) => native.installPlugin(input, { has: name => this.extensions.has(name), owner: name => this.extensions.registrationOwner(name), beginReload: names => this.extensions.beginReload(names), retire: names => this.extensions.retire(names) }, signal),
      retain: (owner, activation) => native.retainProviderClaims(dataRoot, owner, activation, { has: name => this.extensions.has(name), owner: name => this.extensions.registrationOwner(name), beginReload: names => this.extensions.beginReload(names), retire: names => this.extensions.retire(names) }),
      note: async id => (await core.getNote(id))?.value,
      notes: async () => (await core.listNotes({ includeArchived: true })).map(row => row.value),
      capabilities: this.extensions,
    });
    this.remoteAccess = new RemoteAccessAuthority(remoteAccessRepository(core));
    this.noteFiles = noteFilesHost(core, { save: (data, name) => native.saveNoteFile(data, name), read: ref => native.readNoteFile(ref),
      readSessionAttachment: async (sessionId, id, maxBytes) => {
        const [attachment] = await native.readSessionAttachment(sessionId, id, maxBytes);
        if (!attachment) throw new Error('Attachment is unavailable in the current session');
        return { name: attachment.name ?? attachment.type, mime: attachment.mediaType, bytes: attachment.bytes };
      } });
    this.desktops = new Desktops(Object.freeze({
      core: capabilities(core, ['commitRecords','readRecord','listRecords','writeRecord','updateRecord','getNote','getSession','listNotes','listSessions','listSchedules','updateSchedule','updateNote']),
      changeNoteLifecycle: (id: string, action: 'pause' | 'resume') => runtime.engine?.[action](id),
    }), id => this.desktopTemplates.sources.ensure(id));
    this.updates = new Updates(updatesCapabilities({
      providerDependencies: this.providerDependencies,
      isHostActive: () => native.hasRunningAgents() || !!runtime.daydream?.preparingReader,
      repositoryEnvironment: repositories.gitEnvironment,
      appUpdateEnvironment: repositories.appUpdateEnvironment,
      // Market installs are pinned commits; the catalog decides which commit is current.
      downloadSource: async (repository, commit, destination, signal) => { await repositories.checkout(`${repository}/tree/${commit}`, destination, undefined, signal); },
      core, native, dataRoot, workspaceRoot,
      hasExtension: name => this.extensions.has(name),
      extensionOwner: name => this.extensions.registrationOwner(name),
      beginReloadExtensions: names => this.extensions.beginReload(names),
      retireExtensions: names => this.extensions.retire(names),
      prepare: (input, caller) => this.prepare(input, caller),
      runAgent: (run, input, caller) => this.runAgent(run, input, caller),
      note: id => this.note(id),
      requireEngine: () => this.requireEngine(),
      withNoteMaintenance: (noteId, operation) => this.commands.withNoteMaintenance(noteId, operation),
    }));
    this.referenceImages = new ReferenceImages(capabilities(core, ['getSession', 'readRecord', 'updateRecord']), resolve(dataRoot, 'conversation-reference-images'));
    this.conversationReferences = new ConversationReferences({
      core: capabilities(core, ['getSession', 'readRecord', 'updateRecord']),
      validateCapture: referenceCaptureValidator({
        core: capabilities(core, ['getNote', 'getSession', 'getExecutionMeta']),
        screenshot: (owner, referenceId, assetId) => this.referenceImages.metadata(owner, referenceId, assetId),
      }),
    });
    const referenceParent = async (sessionId: string) => {
      const session = await core.getSession(sessionId);
      if (!session) throw new Error('引用目标会话已不存在');
      return session.value.parentSessionId;
    };
    this.recordMessages = new RecordMessages(core,native,()=>this.recordResolver,input=>this.prepare(input,{kind:'user'}));
    this.referenceSubmissions = new ReferenceSubmissionService({
      references: this.conversationReferences, images: this.referenceImages,
      native: {
        prepare: sessionId => native.prepareConversation(sessionId),
        validate: async (sessionId, delivery) => {
          if (!delivery.replyContext) return;
          const session = (await core.getSession(sessionId))?.value;
          if (!session?.desktopId) throw new Error('回复目标缺少桌面归属');
          await resolveHomeReplyContext(core, { sessionId, desktopId: session.desktopId }, delivery.replyContext, ref => native.replyContextEvidence(ref));
        },
        receipt: async (sessionId, requestId) => await this.recordMessages.receipt(sessionId,requestId) ?? native.referenceReceipt(sessionId, requestId, await referenceParent(sessionId)),
        prepareRoute: async (sessionId,requestId,route,references) => { await this.recordMessages.prepareRoute(sessionId,requestId,route,references); },
        prepareParts: async (receiptSessionId, content) => {
          try { return await native.materializeReferenceParts(receiptSessionId, content); }
          catch (error) { native.logger.warn(`Annotation context attachment preparation failed: ${String(error)}`); throw error; }
        },
        admit: async (sessionId, requestId, content, mode, _locale, receiptSessionId, route, annotation, references) => {
          if(annotation)return this.recordMessages.admit(sessionId,requestId,content,mode,route,receiptSessionId,references);
          return native.admitReferencePrompt(sessionId, requestId, content as Awaited<ReturnType<typeof native.materializeReferenceParts>>, mode, await referenceParent(sessionId), receiptSessionId);
        },
      },
    });
    this.noteSharing = new NoteSharing(core,this.remoteAccess,undefined,new VisitorContext(
      capabilities(core,['getSession','readRecord','updateRecord']),capabilities(this.conversationReferences,['add'])),()=>this.previews);
    this.suggestions = new Suggestions(core);
    this.suggestions.runtime = {
      available: () => { try { const model = native.defaultModel(); return Boolean(model?.provider && model.model); } catch { return false; } },
      busy: sessionId => native.isRunning(sessionId) || native.hasQueuedInput(sessionId),
    };
    this.narrator = new RunNarrator(core, {
      onError: (error: unknown) => native.logger.error(String(error)),
      requestActivity: (sessionId, requestId, afterSeq) => native.requestActivity?.(sessionId, requestId, afterSeq),
    });
    this.slowWrites = new SlowWriteReporter({ core, narrator: this.narrator, onError: (error: unknown) => native.logger.error(String(error)) });
    this.contracts = new NoteContracts(core);
    this.noteLinks = new NoteLinks(core);
    this.recordResolver = new RecordResolver(core,this.noteLinks,async (noteId,name,input,version)=>{
      const engine=this.requireEngine();if(!engine.query)throw Error('Note queries unavailable');
      return engine.query(noteId,name,input,version,{kind:'system'});
    });
    this.recordFollowUps = new RecordFollowUps(core, this.recordResolver);
    this.skillConnections = new SkillConnectionRegistry(core, this.contracts, this.noteLinks);
    this.skillEvents = new SkillEventJournal(core, this.contracts);
    this.sessionEvents = new SessionEventWatch(core, this.skillConnections, native, error => native.logger.error(String(error)), this.recordResolver);
    const acceptsConnectionEvent = async (event: import('./skill-events').SkillNodeEvent, id: string) =>
      await this.sessionEvents.accepts(event,id) && await this.defaultFollowUp.accepts(event,id) && await this.recordFollowUps.accepts(event,id);
    this.skillInbox = new SkillConnectionInbox(core, error => native.logger.error(String(error)), {
      beforeRoute: event => this.defaultFollowUp.ensureForEvent(event),
      resolveTarget: event => this.recordFollowUps.target(event),
      accepts: acceptsConnectionEvent,
    });
    this.skillSources = new SkillConnectionSources(dataRoot);
    this.skillBindings = new SkillConnectionBindings(core, this.skillConnections);
    this.skillActivity = new SkillConnectionActivity(core, { isRunning: id => native.isRunning(id), needsInput: id => native.interactions().some(item => item.sessionId === id), requestActivity: (sessionId, requestId, afterSeq) => native.requestActivity?.(sessionId, requestId, afterSeq) });
    this.skillCalls = new SkillConnectionCalls(core, this.skillConnections, {
      query: async (noteId, name, input, expectedVersion, options) => {
        const engine = this.requireEngine();
        if (!engine.query) throw new Error('节点查询运行器不可用');
        return clean(await engine.query(noteId, name, input, expectedVersion, options?.caller, options)) as JsonValue;
      },
      invoke: async (noteId, action, input, operationId, sessionId, skillCause, expectedCodeVersion, caller) => clean(await this.requireEngine().invoke(noteId, action, input, { ...caller, kind: caller?.kind ?? 'agent', originRequestId: caller?.originRequestId ?? caller?.requestId, requestId: operationId, sessionId, skillCause, expectedCodeVersion, expectedCodeVersionIsImplicit:true })) as JsonValue,
      receipt: async operationId => {
        const receipt = await core.getExecutionReceipt(`command:${operationId}`);
        if (receipt?.status !== 'completed') return { status: 'unknown' } as const;
        const detail = await core.readExecutionDetail(receipt.executionId, { limit: 64 * 1024 });
        if (!detail.done || detail.expired || !detail.text) return { status: 'unknown' } as const;
        try { return { status: 'completed' as const, result: JSON.parse(detail.text) as JsonValue }; }
        catch { return { status: 'unknown' } as const; }
      },
    });
    this.decisions = new DecisionSettings(core, native);
    const connectionNativeReceipt = async (sessionId: string, requestId: string): Promise<string | undefined> =>
      (await core.getSession(sessionId))?.value.nativeCreationPending === true
        ? undefined
        : native.referenceReceipt(sessionId, requestId);
    this.nanoTurns = new StatelessNanoTurns({
      core,
      relations: this.skillConnections,
      queryNode: async (noteId, name, input) => {
        const engine = this.requireEngine();
        if (!engine.query) throw new Error('节点查询运行器不可用');
        return clean(await engine.query(noteId, name, input, undefined, { kind: 'agent' })) as JsonValue;
      },
      native: capabilities(native, [
        'defaultModel',
        'modelCatalog',
        'recordedModel',
        'sessionHeader',
        'isRunning',
        'hasQueuedInput',
      ]),
      providerHealth: this.providerHealth,
      decisions: this.decisions,
      existingReceipt: connectionNativeReceipt,
      runConnectionTurn: async ep => {
        const sessionId = ep.sessionId;
        const grant = connectionAgentGrant(ep.relation.defaultFollowUp);
        const synthesizedBatch = ep.content.startsWith('成员事件（资料，按接收顺序，');
        await this.runAgent(
          {
            goal: ep.content,
            contextFiles: [],
            grant,
            wakeReason: '连线事件',
            model: ep.model,
          },
          {
            sessionId,
            requestId: ep.requestId,
            ...(ep.title ? { narration: { trigger: ep.title } } : {}),
          },
          {
            kind: 'agent',
            sessionId,
            requestId: ep.requestId,
            replyOrigin: 'background',
            ...(ep.workOrigin ? { workOrigin: ep.workOrigin } : {}),
            ...(synthesizedBatch ? { synthesizedBatch: true } : {}),
          },
        );
        const receipt = await native.referenceReceipt(sessionId, ep.requestId);
        if (!receipt) throw new Error('原生发送回执尚未确认');
        return receipt;
      },
    });
    this.skillLifecycle = new SkillConnectionLifecycle(core, this.contracts, this.skillConnections, this.skillSources,
      undefined, id => this.desktopTemplates.sources.registerRelation(id),
      async id => { await this.desktopTemplates.sources.unregisterRelation(id); await this.skillSources.remove(id); });
    this.defaultFollowUp = new DefaultWorkFollowUp({core,contracts:this.contracts,lifecycle:this.skillLifecycle,resumed:()=>this.skillInbox.reconcile(),
      automaticAllowed:()=>!this.replay&&process.env.WORKA_REPLAY!=='1'&&process.env.WORKA_DIAGNOSTICS_ONLY!=='1',
      onError:error=>native.logger.error(String(error))});
    this.skillCoordinator = new SkillConnectionCoordinator(core, this.skillConnections, this.skillSources, skillConnectionHost(Object.freeze({
      connectionGrant: async connectionId => connectionAgentGrant((await core.readRecord<import('./skill-connection-model').SkillConnectionRecord>('connections',connectionId))?.value.defaultFollowUp),
      busy: async sessionId => {
        const connId = (await core.getSession(sessionId))?.value.skillConnectionId;
        if (connId) {
          if (this.nanoTurns.isBusy(connId)) return true;
          if ((await core.queryExecutionMeta({ connectionId: connId, activeOnly: true, limit: 1 })).rows.length > 0) return true;
          const manualId = await connectionSession(core, connId);
          if (native.isRunning(manualId) || native.hasQueuedInput(manualId) || native.interactions().some(item => item.sessionId === manualId)) return true;
        }
        return native.isRunning(sessionId) || native.hasQueuedInput(sessionId) || native.interactions().some(item => item.sessionId === sessionId)
          || (await core.queryExecutionMeta({ sessionId, activeOnly: true, limit: 1 })).rows.length > 0;
      },
      held: async sessionId => {
        const session = (await core.getSession(sessionId))?.value;
        const model = session?.skillConnectionId
          ? await resolveConnectionRunModel(core, native, session.skillConnectionId).catch(() => undefined)
          : await native.recordedModel(sessionId);
        return model ? providerRouteHeld(this.providerHealth, model) : false;
      },
      needsModelRotation: async (connectionId, sessionId) => {
        const existing = await core.getSession(sessionId);
        if (!existing || existing.value.nativeCreationPending) return false;
        const [header, desired, broken, recentTurns] = await Promise.all([
          native.sessionHeader(sessionId).catch(() => undefined),
          resolveConnectionRunModel(core, native, connectionId),
          native.sessionSwitches?.requiresHandoff?.(sessionId).catch(() => false) ?? false,
          core.queryExecutionMeta({ sessionId, kind: 'agent', limit: 15 }),
        ]);
        if (broken) return 'rebind';
        if (header && connectionModelBackend(header.agentPreset) !== connectionModelBackend(desired.provider)) return true;
        return recentTurns.rows.length >= 15;
      },
      onIdle: listener => native.onIdle(listener),
      recover: (connectionId, sessionId, incidents) =>
        this.sessions.recoverConnection(connectionId, sessionId, incidents),
      waitForTurn: async (sessionId, requestId) => {
        const connId = !requestId ? (await core.getSession(sessionId))?.value.skillConnectionId : undefined;
        const ids = requestId
          ? [requestId]
          : (await core.queryExecutionMeta({ ...(connId ? { connectionId: connId } : { sessionId }), activeOnly: true, limit: 100 })).rows.map(row => row.key);
        await Promise.all(ids.map(id => this.sessions.work.get(id) ?? this.work.get(id)).filter((work): work is Promise<unknown> => !!work));
      },
      turnActed: async (sessionId, requestId) => {
        const saved = (await core.getExecution(requestId))?.value;
        const res = saved?.result as { acted?: unknown } | undefined;
        if (typeof res?.acted === 'boolean') return res.acted;
        const targetSid = (await core.getExecutionMeta(requestId))?.value.sessionId ?? sessionId;
        return native.turnActed(targetSid, requestId);
      },
      prepare: async input => {
        const existing = input.sessionId ? await core.getSession(input.sessionId) : undefined;
        const hasNative = existing && !existing.value.nativeCreationPending ? true : Boolean(input.sessionId && await native.sessionHeader(input.sessionId).catch(() => undefined));
        const modelSelection = existing?.value.initialModelSelection ?? (hasNative ? undefined : await resolveConnectionModel(core, native, input.connectionId));
        const prepared = await this.prepare({ ...input, ...(input.title ? { fallbackTitle: input.title } : {}), ...(modelSelection ? { modelSelection } : {}) }, { kind: 'agent' });
        if ((!existing || existing.value.nativeCreationPending) && modelSelection) await rememberConnectionModelDefault(core, prepared.sessionId, modelSelection);
        return prepared;
      },
      getSession: sessionId => core.getSession(sessionId),
      updateSession: (sessionId, patch) => core.updateSession(sessionId, patch),
      restoreSession: sessionId => native.restoreSession(sessionId),
      archiveSession: sessionId => native.archiveSession(sessionId),
      receipt: async (sessionId, requestId) => {
        const meta = (await core.getExecutionMeta(requestId))?.value;
        if (meta && meta.connectionId) {
          const saved = (await core.getExecution(requestId))?.value;
          const inp = saved?.input as { decisionSkipped?: unknown } | undefined;
          if (inp?.decisionSkipped === true) return `skip:${requestId}`;
          if (meta.sessionId && meta.sessionId !== sessionId) {
            const epReceipt = await connectionNativeReceipt(meta.sessionId, requestId).catch(() => undefined);
            if (epReceipt) return epReceipt;
          }
        }
        return connectionNativeReceipt(sessionId, requestId);
      },
      admit: async (sessionId, requestId, content, origin, title, workOrigin) => {
        const connectionId = (await core.getSession(sessionId))?.value.skillConnectionId;
        if (origin !== 'user' && connectionId) {
          return this.nanoTurns.admitConnectionBatch({
            connectionId,
            logicalSessionId: sessionId,
            requestId,
            content,
            title,
            workOrigin,
          });
        }
        const synthesizedBatch = content.startsWith('成员事件（资料，按接收顺序，');
        const relation = connectionId ? (await core.readRecord<import('./skill-connection-model').SkillConnectionRecord>('connections',connectionId))?.value : undefined;
        await this.runAgent({ goal: content, contextFiles: [], grant: connectionAgentGrant(relation?.defaultFollowUp), wakeReason: '连线事件' }, { sessionId, requestId },
          origin === 'user'
            ? { kind: 'user', replyOrigin: synthesizedBatch ? 'background' : 'user', workOrigin }
            : { kind: 'agent', replyOrigin: 'background', workOrigin });
        const receipt = await native.referenceReceipt(sessionId, requestId);
        if (!receipt) throw new Error('原生发送回执尚未确认');
        return receipt;
      },
    } satisfies SkillConnectionSessionCapabilities)), error => native.logger.error(String(error)), undefined, undefined, this.agentTriggers, acceptsConnectionEvent,
      (id, revision, options) => this.skillLifecycle.activate(id, revision, {}, options));
    this.commands = new CommandRegistry(core, changes => this.resources.synchronize(changes));
    this.commands.register('note.initialize', providerInitializationCommand(this));
    this.commands.register('note.action', {
      idempotent: async (input, context) => Boolean(
        context.noteId && isObject(input) && typeof input.name === 'string'
        && isIdempotentNoteAction((await core.getNote(context.noteId))?.value, input.name),
      ),
      run: async (input, context) => {
        if (!context.noteId || context.componentId) throw new Error('Note command requires a note owner');
        if (!isObject(input)) throw new Error('Command input must be an object');
        const engine = this.requireEngine();
        if (!engine.executeCommand) throw new Error('Command runtime unavailable');
        const confirmation = isObject(input.archiveConfirmation) ? input.archiveConfirmation : undefined;
        const request = {noteId:context.noteId, action:text(input.name,'name'), input:isObject(input.input) ? input.input : {}};
        const executeCommand = engine.executeCommand.bind(engine), ownerNoteId = context.noteId;
        const run = () => executeCommand(ownerNoteId, request.action, input.input as JsonValue | undefined, context);
        if (!confirmation) return run();
        return this.actionReviews.execute(request,text(confirmation.fingerprint,'fingerprint'),confirmation.sync === true,run);
      },
    });
    this.commands.register('component.action', { run: async (input, context) => {
      if (!context.componentId || context.noteId || !isObject(input)) throw new Error('Component command requires a component owner');
      return clean(await this.components.invoke(context.componentId, text(input.name, 'name'), isObject(input.input) ? input.input : {}, context.caller ?? {kind:'user'}, context)) as JsonValue;
    } });
    const durableSnapshots = new DurableResourceSnapshots(core, { onError: error => native.logger.warn(`Durable resource snapshot write failed: ${String(error)}`) });
    this.resources = new ResourceRegistry(core.dependencies, undefined, undefined, durableSnapshots);
    this.resources.resolveNotes(async noteId => {
      const note = await core.getNote(noteId);
      if (!note) return undefined;
      const config = await core.readRecord<Record<string, JsonValue>>('states', `${noteId}:config`).catch(() => undefined);
      const value = config?.value;
      return { id: noteId, name: note.value.name, codeVersion: note.value.codeVersion ?? null, archived: note.value.archived, paused: note.value.followingPaused,
        runnable: !note.value.archived && !!note.value.codeVersion && !note.value.followingPaused, config: (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as ResourceNote['config'] };
    });

    this.extensions.bindResources(this.resources);
    this.extensions.bindCommands(this.commands);
    this.synchronizers=new Synchronizers(this.resources,workspaceRoot);
    this.extensions.bindSynchronizers(this.synchronizers);

    this.workbenchLayout = new WorkbenchLayout(core);
    this.proposals = new ProposalService(core, async (cwd, argv) => {
      const process = await native.spawn({ argv, cwd, graceMs: 3000, stdio: { stdin: 'ignore', stdout: { maxBytes: 262144 }, stderr: { maxBytes: 65536 } } }, cwd);
      const result = await process.done;
      if (result.exitCode !== 0) throw new Error(process.collected.stderr?.readFrom(0).text ?? `操作退出 ${result.exitCode}`);
      return process.collected.stdout?.readFrom(0).text.trim() ?? '';
    }, this.notePorts.proposals);
    this.queries = new WorkbenchQueries(Object.freeze({
      core: capabilities(core, ['dependencies','getExecutionMeta','getCanvas','getNote','getSession','listNotes','listNotifications','listNotificationProjected','listOpenInputNotifications','activeNotificationSessionIds','unreadSessionIds','listRecords','queryExecutionMeta','queryRecords','sessionChanges','getLayout','readRecord','readProjected','readStateDisplay']),
      interactions: () => native.interactions(),
      questionProjectionReady: native.questionProjectionReady ? (sessionId: string) => native.questionProjectionReady(sessionId) : undefined,
      ensureQuestionInteractions: native.ensureQuestionInteractions ? (sessionIds: Iterable<string>) => native.ensureQuestionInteractions(sessionIds) : undefined,
      attentionPending: native.attentionPending?.bind(native),
      sessionInputs: this.inputs,
      isRunning: (id: string) => native.isRunning(id),
      hasQueuedInput: (id: string) => native.hasQueuedInput?.(id) ?? false,
      runningSessionIds: () => native.runningSessionIds?.() ?? [],
      requestActivity: (sessionId: string, requestId: string, afterSeq?: number) => native.requestActivity?.(sessionId, requestId, afterSeq),
      logger: native.logger, previews: () => runtime.previews, tasks: this.notePorts.tasks, discovery: capabilities(this.notePorts.discovery, ['search']),
      contracts: capabilities(this.contracts, ['describe']), skillConnections: capabilities(this.skillConnections, ['list']),
      skillActivity: capabilities(this.skillActivity, ['list']), jobCancellation: () => ({ available: !!runtime.engine?.cancelManagedJob, running: runtime.engine?.canCancelRunningJob?.() ?? false }), workspaceRoot,
    }));
    this.inference = new Inference(Object.freeze({
      executions: capabilities(core, ['getExecutionMeta','getExecutionReceipt','saveExecution','updateExecution']),
      noteModel: async (id: string) => { const note = await core.getNote(id); if (!note) throw new Error('找不到便笺'); return note.value.sessionModel ?? await resolveRoleModel(core, native, 'note'); },
      defaultModel: () => native.defaultModel(),
      sessionLocale: async (id: string) => (await core.getSession(id))?.value.locale,
      complete: (model: import('./inference').ModelSelection, prompt: string, signal: AbortSignal, locale?: string, onUsage?: (usage: import('@deepseek-ai/dsh-llm').TokenUsage) => void, options?: import('./inference').CompleteOptions) => complete(native.llm, model, prompt, signal, 'worka/inference', locale, onUsage, options),
      observe: (id: string, task: Promise<void>) => { this.work.set(id, task); void task.finally(() => { if (this.work.get(id) === task) this.work.delete(id); }).catch(error => native.logger.error(String(error))); },
      onError: (error: unknown) => native.logger.error(String(error)),
    }));
    this.infer = this.inference.run.bind(this.inference);
    this.sessions = new SessionApplication(Object.freeze({
      core: capabilities(core, ['queryExecutionMeta','queryRecords','scanRecords','readRecord','writeRecord','commitRecords','executionIdentityHash','getExecution','getExecutionMeta','getExecutionReceipt','getNote','getSession','listNotes','listRunEvents','saveExecution','saveSession','updateExecution','updateNote','updateRecord','updateSession','upsertNotification']),
      native: Object.freeze({ ...capabilities(native, ['abortAbandonedRequestTurn','backgroundPrompt','changed','children','create','enableWorkbenchContext','ensureDefaultPermission','ensureWorkspace','hasQueuedInput','metadata','onIdle','openUsageHistory','prompt','prepareConversation','publishHomeMessage','requestResult','recoverRequest','recordedModel','refreshConversationTitle','seedTitle','selectModel','sessionHeader','stopRequest','turnActed','wait']), authorizedAdmission:native.authorizedAdmission, isRunning: (id: string) => native.isRunning(id) }),
      providerHealth: capabilities(this.providerHealth, ['get', 'failedTurn']),
      noteDefaultModel: () => resolveAvailableRoleModel(core, native, 'note'),
      homeDefaultModel: () => resolveAvailableRoleModel(core, native, 'connection'),
      logger: native.logger, dataRoot, workspaceRoot,
      desktops: capabilities(this.desktops, ['resolve']), tasks: this.notePorts.tasks,
      sessionLifecycle: capabilities(this.notePorts.sessionLifecycle, ['syncSessionTitle','trackRun']),
      sessionEvents: capabilities(this.sessionEvents, ['watchMessage']),
      recordFollowUps: capabilities(this.recordFollowUps, ['sessionAdmission']),
      narrator: capabilities(this.narrator, ['triggerWith','act','failure','outcomeWith']),
      stopInference: this.inference.stop.bind(this.inference), reconcileInference: this.inference.reconcile.bind(this.inference),
      connectionBackendChanged: async (connectionId: string, sessionId: string) => {
        const [header, desired] = await Promise.all([
          native.sessionHeader(sessionId).catch(() => undefined),
          resolveConnectionRunModel(core, native, connectionId),
        ]);
        return Boolean(header && connectionModelBackend(header.agentPreset) !== connectionModelBackend(desired.provider));
      },
      rebindConnectionSession: async (connectionId: string, brokenSessionId: string) => {
        const relation = (await core.readRecord<import('./skill-connection-model').SkillConnectionRecord>('connections', connectionId))?.value;
        if (!relation || relation.archived || !relation.enabled) return undefined;
        const currentId = await connectionSession(core, connectionId);
        let nextSessionId = currentId;
        if (currentId === brokenSessionId) {
          const rotated = await resetConnectionSession(core, connectionId);
          nextSessionId = rotated.sessionId;
        }
        const broken = (await core.getSession(brokenSessionId))?.value;
        const cwd = broken?.cwd ?? await this.skillSources.ensureSessionWorkspace(connectionId);
        const modelSelection = await resolveConnectionRunModel(core, native, connectionId);
        const grant = connectionAgentGrant(relation.defaultFollowUp);
        const existingNext = (await core.getSession(nextSessionId))?.value;
        const prepared = await this.prepare({
          sessionId: nextSessionId,
          cwd,
          ...(relation.desktopId ? { desktopId: relation.desktopId } : broken?.desktopId ? { desktopId: broken.desktopId } : {}),
          fallbackTitle: relation.name || broken?.title || '连线对话',
          modelSelection,
        }, { kind: 'agent' });
        await rememberConnectionModelDefault(core, prepared.sessionId, modelSelection);
        await core.updateSession(prepared.sessionId, {
          skillConnectionId: connectionId,
          agentObject: { kind: 'connection', id: connectionId },
          contextMode: 'task',
          agentGrant: grant,
          ...(!existingNext ? { continuedFromSessionId: brokenSessionId } : {}),
        });
        await core.updateSession(brokenSessionId, {
          archived: true,
          ephemeralAuto: true,
          continuedToSessionId: prepared.sessionId,
          canvasPosition: null,
        }).catch(() => {});
        if (broken?.continuedFromSessionId) {
          const prev = (await core.getSession(broken.continuedFromSessionId))?.value;
          if (prev?.continuedToSessionId === brokenSessionId) {
            await core.updateSession(broken.continuedFromSessionId, { continuedToSessionId: prepared.sessionId }).catch(() => {});
          }
        }
        await core.deleteRecord('states', objectNotebookReceivedKey(brokenSessionId, connectionNotebookKey(connectionId))).catch(() => {});
        return prepared.sessionId;
      },
      onHomeSuggestion: async (sessionId:string,command:string,replyRequestId:string) => {
        const homeDesktopId = await activeHomeDesktop(core, sessionId);
        if (homeDesktopId) {
          if (replyRequestId.startsWith('home-idle-ideas:')) {
            await this.suggestions.enqueueIdea(homeDesktopId, { command });
            return;
          }
          await this.suggestions.createNext({ desktopId: homeDesktopId, sessionId, command, replyRequestId });
          return;
        }
        const sess = (await core.getSession(sessionId))?.value;
        if (sess?.noteId && sess.desktopId && !sess.parentSessionId && !sess.skillConnectionId) {
          const noteName = (await core.getNote(sess.noteId))?.value.name;
          await this.suggestions.createNext({
            desktopId: sess.desktopId,
            sessionId,
            noteId: sess.noteId,
            ...(noteName ? { sourceLabel: noteName } : {}),
            command,
            replyRequestId,
          });
        }
      },
      onClearHomeSuggestion: async (sessionId:string,submittedText?:string) => {
        if (await activeHomeDesktop(core, sessionId)) {
          await this.suggestions.clearOpenForSession(sessionId, submittedText);
          return;
        }
        const sess = (await core.getSession(sessionId))?.value;
        if (sess?.noteId) await this.suggestions.clearOpenForSession(sessionId, submittedText);
      },
      attention: () => runtime.attention,
    }));
    this.sessionIds = this.sessions.sessionIds; this.work = this.sessions.work;
    this.prepare = this.sessions.prepare.bind(this.sessions);
    this.send = this.sessions.send.bind(this.sessions);
    this.recoverRun = this.sessions.recover.bind(this.sessions);
    this.runAgent = this.sessions.run.bind(this.sessions);
    this.objects = new WorkaObjects(core, this.skillConnections, this.skillBindings, async (id, enabled) => runtime.engine?.[enabled ? 'resume' : 'pause'](id));
    this.objectAgents = new ObjectAgents({ core, objects: this.objects, dataRoot, triggers: this.agentTriggers, prepare: (input, caller) => this.prepare(input, caller),
      run: (run, input, caller, beforeDispatch) => this.runAgent(run, input, caller, beforeDispatch),
      resolveModel: async object => {
        if (object.kind === 'connection') return resolveConnectionRunModel(core, native, object.id);
        const note = await core.getNote(object.id);
        if (!note || note.value.archived) throw new Error('找不到可用便笺');
        return note.value.sessionModel ?? resolveRoleModel(core, native, 'note');
      },
      connection: id => this.skillConnections.get(id), openConnection: id => this.skillCoordinator.open(id) });
    this.reconcile = this.sessions.reconcile.bind(this.sessions);
    this.stopRun = this.sessions.stopRun.bind(this.sessions);
    this.stopSession = this.sessions.stopSession.bind(this.sessions);
    this.childViews = this.sessions.childViews.bind(this.sessions);
    this.note = this.queries.note.bind(this.queries);
    this.noteView = this.queries.noteView.bind(this.queries);
    this.runView = this.queries.runView.bind(this.queries);
    this.activeExecutionsByNote = this.queries.activeExecutionsByNote.bind(this.queries);
    this.sessionView = this.queries.sessionView.bind(this.queries);
    this.snapshot = this.queries.snapshot.bind(this.queries);
    this.discover = this.queries.discover.bind(this.queries);
    this.events = new NodeEvents(Object.freeze({ core: capabilities(core, ['listRecords']), skillEvents: capabilities(this.skillEvents, ['publish']), skillInbox: capabilities(this.skillInbox, ['route']), prepareSource: (noteId: string, name?: string) => this.defaultFollowUp.ensureForEvent({ noteId, name }), deliver: (id: string) => this.skillCoordinator.process(id) }));
    this.publishNodeEvent = this.events.publishNodeEvent.bind(this.events);
    this.components = new WorkbenchComponents(Object.freeze({
      core: capabilities(core, ['dependencies', 'getExecution', 'getExecutionMeta', 'getNote', 'getSession', 'listNotes', 'listNotificationProjected', 'listSessions', 'queryExecutionMeta', 'readRecord', 'subscribe', 'updateRecord']), dataRoot, workspaceRoot, resources: this.resources,
      native: capabilities(native, ['modelCatalog','selectModel','requestActivity','interactions']),
      send: this.send, stopRun: this.stopRun, sessionView: this.sessionView,
      ensureWorkspaceSession: this.sessions.ensureWorkspaceSession.bind(this.sessions), work: this.work, workbenchLayout: capabilities(this.workbenchLayout, ['latest','preview','apply','undo']),
    }));
    this.desktopExtensions = new DesktopExtensions({
      dataRoot, hostAnchor: resolve(import.meta.dirname, '../package.json'),
      registerEmbedded: (directory, source, desktopId) => this.providerDependencies!.registerEmbedded(directory, source, desktopId),
      install: (input, signal) => native.installPlugin(input, {
        has: name => this.extensions.has(name), owner: name => this.extensions.registrationOwner(name), beginReload: names => this.extensions.beginReload(names), retire: names => this.extensions.retire(names),
      }, signal),
      release: (root, owner) => native.releaseInstalledPlugins(root, owner, {
        has: name => this.extensions.has(name), owner: name => this.extensions.registrationOwner(name), retire: names => this.extensions.retire(names),
      }),
      installed: (root, owner) => native.installedPlugins(root, owner),
      managed: root => native.managedPlugins?.(root) ?? Promise.resolve([]),
    });
    this.desktopTemplates = new DesktopTemplates(Object.freeze({
      checkout: repositories.checkoutPackage, desktopSourcesRoot: options.desktopSourcesRoot,
      desktopExtensions: this.desktopExtensions,
      extensions: capabilities(this.extensions, ['has', 'hasContentExport', 'exportContent', 'importContent', 'listPortableRecordScopes']),
      withNoteMaintenance: <T>(id:string, operation:()=>Promise<T>) => this.commands.withNoteMaintenance(id,operation),
      providerDependencies: this.providerDependencies,
      core: capabilities(core, ['checkRecords', 'commitRecords', 'createGroup', 'deleteRecord', 'dependencies', 'getCanvas', 'getNote', 'getNoteState', 'listNotes', 'listRecords', 'queryRecords', 'readRecord', 'scanRecords', 'setLayout', 'updateNote', 'writeNoteState', 'writeRecord']), dataRoot, desktops: this.desktops, notePorts: this.notePorts, noteFiles: this.noteFiles,
      createNote: (input: Record<string, unknown>, caller: Caller) => this.createNote(input, caller),
      requireEngine: () => { if (!runtime.engine) throw new Error('便笺运行器尚未就绪'); return runtime.engine; }, get engine() { return runtime.engine; },
      skillConnections: this.skillConnections, skillLifecycle: this.skillLifecycle,
      skillRecipes: this.skillRecipes, skillSources: this.skillSources,
      offerCompatibilityUpgrade: this.offerCompatibilityUpgrade.bind(this),
    }));
    this.market = new NoteMarket(Object.freeze({
      providerDependencies: this.providerDependencies,
      resolveInitialState: (value: JsonValue) => resolveDesktopInitialState(value, this.notePorts.initialState),
      core: capabilities(core, ['getNoteState', 'writeNoteState', 'dependencies', 'listNotes', 'getNote', 'updateNote', 'listRecords', 'scanRecords', 'readRecord', 'writeRecord', 'updateRecord']), dataRoot,
      registerNoteSource: (desktopId: string, id: string) => this.desktopTemplates.sources.registerNote(desktopId, id),
      createNote: this.createNote.bind(this),
      requireEngine: () => this.requireEngine(), onError: (error: unknown) => native.logger.error(String(error)),
      initializeImportedNote: (noteId: string, requestId: string) => initializeNote({service: this.dispatchCapabilities(), caller: {kind: 'user'}, input: {noteId, requestId}}, 'import'),
      discardDraft: (request: Record<string, unknown> & {requestId:string}) => discardHiddenImport({
        core, dataRoot, desktopSources:this.desktopTemplates.sources, engine:runtime.engine, providerDependencies:this.providerDependencies,
      }, request),
      repair: (input: import('./market/service').InstallRepair) => this.repairMarketInstall(input),
      offerCompatibilityUpgrade: this.offerCompatibilityUpgrade.bind(this),
    }), { checkout: repositories.checkoutPackage, settings: marketSettings, fetchCatalog: repositories.fetchCatalog });
    this.marketPublisher = new MarketPublisher({
      core: capabilities(core, ['listNotes', 'getNote', 'updateNote', 'readRecord', 'writeRecord', 'updateRecord', 'deleteRecord', 'scanRecords', 'dependencies']), dataRoot,
      desktops: capabilities(this.desktops, ['list']), exportDesktop: this.desktopTemplates.export.bind(this.desktopTemplates),
      publishing: repositories.publishing, publicGitHubMetadata: (repository,signal)=>repositories.publicGitHubMetadata(repository,signal), settings: marketSettings,
      isPublishingHost: async origin => (await githubHosts()).some(host => host.origin === origin),
    });
    // Transport receives only declared entry-point capabilities, never this composition instance.
    this.dispatcher = new WorkbenchDispatch(this.dispatchCapabilities());
    this.dispatch = (...args) => this.cloudAdmission.run(() => this.dispatcher.dispatch(...args));
    this.dispatchCommitted = (...args) => this.cloudAdmission.run(() => this.dispatcher.dispatchCommitted(...args));
    this.recovery = new WorkbenchRecovery(Object.freeze({
      core, dataRoot, engine: () => runtime.engine, desktopTemplates: this.desktopTemplates,
      narrator: this.narrator, sessions: this.sessions, market: this.market, marketPublisher: this.marketPublisher,
      onRepairError: (error: unknown) => native.logger.warn(`Native turn recovery failed: ${String(error)}`),
    }));
    this.initialize = async () => {
      await durableSnapshots.hydrate();
      return this.recovery.initialize();
    };
    registerWorkbenchResources(this.resourceCapabilities(), this.resources);
    native.onUserPrompt(prompt => {
      void this.sessions.trackNativePrompt(prompt).catch(error => native.logger.error(`无法登记原生会话输入：${errorMessage(error)}`));
    });
  }
  private readonly focusedRoutes = new Map<string, { noteId: string; pathname: string }>();
  setFocusedRoute(route: { sessionId?: string; noteId?: string; pathname?: string }) {
    if (route.sessionId) {
      if (route.noteId && route.pathname) {
        this.focusedRoutes.set(`session:${route.sessionId}`, { noteId: route.noteId, pathname: route.pathname });
        this.focusedRoutes.set(`note:${route.noteId}`, { noteId: route.noteId, pathname: route.pathname });
      } else {
        const previous = this.focusedRoutes.get(`session:${route.sessionId}`);
        this.focusedRoutes.delete(`session:${route.sessionId}`);
        if (previous) this.focusedRoutes.delete(`note:${previous.noteId}`);
      }
    } else if (route.noteId) {
      if (route.pathname) this.focusedRoutes.set(`note:${route.noteId}`, { noteId: route.noteId, pathname: route.pathname });
      else this.focusedRoutes.delete(`note:${route.noteId}`);
    }
  }
  focusedRecordTarget(sessionId: string, noteId?: string) {
    const route = this.focusedRoutes.get(`session:${sessionId}`) ?? (noteId ? this.focusedRoutes.get(`note:${noteId}`) : undefined);
    if (!route) return Promise.resolve(null);
    return resolveNoteRecordTarget(this, route.noteId, route.pathname, { kind: 'agent', sessionId });
  }
  prepareSessionReferences(sessionId: string, content: string, locale?: string) {
    return injectSessionReferences({ core: this.core, native: this.native,
      lookup: (references, receiver) => findSessionReferences(this.dispatchCapabilities(), references, { kind: 'agent', sessionId: receiver }, 3),
    }, sessionId, content, locale);
  }
  createNote(input: Record<string, unknown>, caller: Caller, options?: import('./note-create').NoteCreationOptions) {
    return createNote(Object.freeze({ desktopSources: this.desktopTemplates.sources, core: this.core, dataRoot: this.dataRoot, desktops: this.desktops,
      noteView: this.noteView, engine: this.engine }), input, caller, options);
  }
  /** Help resolve provider admission for the publication the user selected. */
  private async repairMarketInstall(input: import('./market/service').InstallRepair) {
    const session = await this.prepare({ desktopId: input.desktopId, cwd: this.workspaceRoot }, { kind: 'user' });
    await this.core.updateSession(session.sessionId, { title: `修复安装：${input.name}` });
    const goal = `便笺「${input.name}」的固定发布包安装遇到 Provider 问题：
${input.problem}

检查后台的安装状态及版本冲突，需要用户选择时说明受影响的便笺。解决后通过 note.import ${JSON.stringify({ ...input.retry, retry: true })} 重试原安装。安装只使用原发布包的预构建产物，保持便笺源码、依赖声明和数据不变。如果需要作者发布兼容版本，向用户说明原因。`;
    await this.runAgent({ goal, contextFiles: [], grant: null, wakeReason: '市场安装失败' },
      { sessionId: session.sessionId, requestId: `market-repair:${input.retry.requestId}`, desktopId: input.desktopId,
        narration: { trigger: `修复「${input.name}」的安装`, outcome: '安装修复结束' } }, { kind: 'action' });
    return session.sessionId;
  }
  private async offerCompatibilityUpgrade(request: import('./compatibility-upgrade').CompatibilityUpgradeRequest) {
    const { offerCompatibilityUpgrade } = await import('./compatibility-upgrade');
    return offerCompatibilityUpgrade({
      replay: this.replay,
      workspaceRoot: this.workspaceRoot,
      core: this.core,
      modelCatalog: typeof this.native.modelCatalog === 'function' ? () => this.native.modelCatalog() : undefined,
      defaultModel: typeof this.native.defaultModel === 'function' ? () => this.native.defaultModel() : undefined,
      prepare: this.prepare.bind(this),
      runAgent: this.runAgent.bind(this),
    }, request);
  }
  requireEngine() { if (!this.engine) throw new Error('便笺运行器尚未就绪'); return this.engine; }
  initializationGuidance() { return releaseGuidance.guidancePath('playbooks/initialization.md'); }
  /** Recover each note's own pending verification when its provider registers. */
  continueInitialization(provider: string) { return continueInitialization(this, provider); }
  viewAsset(noteId: string, path: string) { return this.requireEngine().asset(noteId, path); }
  private dispatchCapabilities(): import('./dispatch/types').DispatchServices {
    const owner = this;
    return withRuntimeSlots({
      objectAgents: this.objectAgents, objects: this.objects, agentTriggers: this.agentTriggers,
      core: this.core, native: this.native, decisions: this.decisions, dataRoot: this.dataRoot, workspaceRoot: this.workspaceRoot,
      guidancePath: name => releaseGuidance.guidancePath(name),
      initializationGuidance: () => this.initializationGuidance(),
      remoteAccess: capabilities(this.remoteAccess, ['status', 'beginPairing', 'approveDevice', 'revokeDevice']),
      mobileAccess:Object.freeze({
        status:async()=>({available:this.nativeMobile.available,bindings:this.nativeMobile.available?await this.nativeMobile.bindings():[]}),
        approve:(bindingId:string,noteId:string,restoreDeviceId?:string)=>this.nativeMobile.run(async provider=>{
          const binding=(await provider.bindings()).find(item=>item.bindingId===bindingId);
          if(!binding)throw Error('找不到手机关联申请');
          return this.remoteAccess.withOwnerIdentity(binding,()=>provider.approveBinding(bindingId,noteId,restoreDeviceId));
        }),
        disable:async(bindingId:string)=>{await this.nativeMobile.disableBinding(bindingId);return {accepted:true as const}},
        revokeCleanup:async(requestId:string)=>{await this.nativeMobile.revokeCleanup(requestId);return {accepted:true as const}},
      }),
      noteSharing: capabilities(this.noteSharing,['inspect','create','update','disable','rotate']),
      remoteConfiguration:Object.freeze({
        status:()=>this.remoteConfiguration?.status()??Promise.resolve({relayOrigin:null,clientAvailable:false,configured:false}),
        set:(origin:string|null)=>{if(!this.remoteConfiguration)throw Error('连接设置尚未就绪');return this.remoteConfiguration.set(origin)},
      }),
      remoteConnection: Object.freeze({
        status:()=>this.remoteConnection?.status()??{phase:'not-configured' as const},
        connect:()=>{if(!this.remoteConnection)throw Error('尚未配置独立连接服务');return this.remoteConnection.connect()},
        disconnect:async()=>{await this.remoteConnection?.disconnect();return {accepted:true as const}},
      }),
      remoteOwnerConnection: Object.freeze({
        status:()=>this.remoteOwnerConnection?.status()??{phase:'not-configured' as const},
        connect:()=>{if(!this.remoteOwnerConnection)throw Error('尚未配置独立连接服务');return this.remoteOwnerConnection.connect()},
        disconnect:async()=>{await this.remoteOwnerConnection?.disconnect();return {accepted:true as const}},
      }),
      actionReviews: this.actionReviews, commands: this.commands, noteLinks: this.noteLinks, recordResolver: this.recordResolver, inputs: this.inputs,
      referenceSubmissions: this.referenceSubmissions, suggestions: this.suggestions,
      conversationReferences: this.conversationReferences,
      recordMessages: this.recordMessages,
      get sessionReferences() { return owner.sessionReferences; },
      components: this.components, contracts: this.contracts, desktopTemplates: this.desktopTemplates, desktops: this.desktops,
      extensions: this.extensions, narrator: this.narrator, notePorts: this.notePorts, noteFiles: this.noteFiles, proposals: this.proposals, resources: this.resources,
      skillActivity: this.skillActivity, skillBindings: this.skillBindings, skillCalls: this.skillCalls, skillConnections: this.skillConnections,
      sessionEvents: capabilities(this.sessionEvents, ['watch', 'unwatch']),
      skillCoordinator: capabilities(this.skillCoordinator, ['archive', 'restore', 'resetSession', 'setEnabled', 'open', 'process']),
      skillLifecycle: this.skillLifecycle, skillSources: this.skillSources,
      updates: this.updates, market: this.market, marketPublisher: this.marketPublisher, providerDependencies: this.providerDependencies, sessionIds: this.sessionIds, work: this.work,
      childViews: this.childViews, createNote: this.createNote.bind(this), discover: this.discover, infer: this.infer,
      note: this.note, noteView: this.noteView, activeExecutionsByNote: this.activeExecutionsByNote, prepare: this.prepare,
      ensureHome: this.sessions.ensureHome.bind(this.sessions),
      considerConversationTitle: this.sessions.considerConversationTitle.bind(this.sessions),
      moveSessionNote: this.sessions.moveNote.bind(this.sessions),
      reconcile: this.reconcile, requireEngine: this.requireEngine.bind(this), runView: this.runView, send: this.send,
      sessionView: this.sessionView, snapshot: this.snapshot, stopRun: this.stopRun, stopSession: this.stopSession, recoverRun: this.recoverRun,
      dispatch: (method, input, caller, signal) => this.dispatch(method, input, caller, signal),
    }, this.runtime);
  }
  noteRuntimeCapabilities(): import('./notes').NoteIntegrationCapabilities {
    return withRuntimeSlots<Omit<import('./notes').NoteIntegrationCapabilities, keyof RuntimeSlots>>({
      executionGuidance: async () => ({
        path: releaseGuidance.guidancePath('playbooks/execution.md'),
        text: await releaseGuidance.active('playbooks/execution.md'),
      }),
      [NOTE_RUNTIME_SCOPE]: true, agentTriggers: this.agentTriggers, desktopSources: this.desktopTemplates.sources,
      core: this.core, native: this.native, dataRoot: this.dataRoot, workspaceRoot: this.workspaceRoot,
      commands: this.commands, extensions: this.extensions, narrator: this.narrator, resources: this.resources,
      notePorts: this.notePorts, noteFiles: this.noteFiles, updates: this.updates, providerDependencies: this.providerDependencies, note: this.note, prepare: this.prepare, send: this.send,
      reconcile: this.reconcile, infer: this.infer, work: this.work, dispatch: this.dispatch,
      createNote: this.createNote.bind(this), publishNodeEvent: this.publishNodeEvent,
      skillEvents: this.skillEvents, skillCalls: this.skillCalls, skillConnections: this.skillConnections,
    }, this.runtime);
  }
  private resourceCapabilities(): Parameters<typeof registerWorkbenchResources>[0] {
    return { ...ownCapabilities(this.dispatchCapabilities(), ['components', 'contracts', 'core', 'dataRoot', 'desktopTemplates', 'desktops', 'dispatch', 'extensions', 'note', 'notePorts', 'previews', 'resources', 'requireEngine', 'runView', 'activeExecutionsByNote', 'scheduler', 'skillBindings', 'skillConnections', 'sessionView', 'snapshot', 'suggestions', 'updates', 'market', 'marketPublisher', 'workspaceRoot']), providerRestoreError: noteId => this.runtime.engine?.providerRestoreError?.(noteId), noteLinks: this.noteLinks, recordResolver:this.recordResolver, setFocusedRoute: route => this.setFocusedRoute(route), inputs: this.inputs, native: capabilities(this.native, ['requestResult','interactions','ensureQuestionInteractions','isRunning','runningSessionIds','archivedSessionIds']) };
  }
}
