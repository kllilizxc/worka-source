import { requestHomeReplyContext } from './home-reply-context';
import { recoverReminderScheduleExecution } from './execution/schedule-reminder';
import { delegatedRequestLanguageContext } from './request-language-context';
import { installSessionReferenceStep } from './session-reference-injection';
import { resolveReferenceInput } from './session-reference-input';
import { discoverSessionReferenceChild } from './session-reference-child';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { connectedNoteContext } from './skills-library';
import { CloudControl,durableCloudReceiver } from './cloud-control';
import { CloudQuiescence, combineCloudProducers } from './cloud-quiescence';
import { cloudControlHttp } from './cloud-control-http';
import {SessionNotifications} from './session-notifications';
import { agentToolDenial, installAgentFileGuard, installAgentToolSchemas } from './agent-runtime';
import { installObjectReadTools, objectTreeMap } from './object-read-tree';
import { contextSoftBudget } from './context-consumption';
import { installDiagnosticModelGuard } from './diagnostic-startup';
import { allowUnlistedCodexModels } from './relay-codex-models';
import { restrictNativeReminders } from './native-schedule-tools';
import { skillConnectionContext } from './skill-connection-context';
import { OFFICIAL_RELAY_ORIGIN, relayAddress } from './remote-access/configuration';
import { ShareConfiguration } from './remote-access/share-configuration';
import { SessionModelSwitch } from './application/session-model-switch';
import { installOwnerAccess } from './remote-access/install';
import { NativeClientAssets } from './remote-access/native-client-assets';
import { NativeBootBatches } from './remote-access/native-boot-batches';
import { cloudAccessFromEnvironment, cloudWorkspaceSourceFromEnvironment } from './remote-access/cloud-access';
import { writeFileAtomic } from './atomic-file';
import { mountDesktopHost } from './desktop-host';
import { DesktopUpdateStartup } from './updates/desktop-startup';
import { assertNativeClient } from './native-client-verification';
import { assertNativePreset } from './native-preset-verification';
import { assertBundledExtensions, monitorBundledExtensionHealth } from './bundled-extension-health';
import type {} from '@deepseek-ai/dsh-client-modules';
import { registerNoteSkills } from './note-skill-provider';
import { activeExecutableContract, isIdempotentNoteAction } from './note-capabilities';
import { createIsolatedPluginRunner } from './provider-process';
import { WORKA_PROTOCOL_VERSION } from './protocol';
import { NativeInputNotifications, reconcileInfoNotifications, reconcileStaleActionNotifications } from './notification-reconciliation';
import { archiveShutdownInterruptedFailures } from './run-operations';
import { enableStateAutoVacuum } from './core/state-compaction';
import { createExtensionHost, createExtensionResumeGate } from './extension-host';
import { bindExtensionHostRegistration } from './extension-host-registration';
import { MediaCapabilities } from './media-capabilities';
import { ResourceScope } from './resource-scope';
import { ThemeService } from './themes';
import { HomeAttention } from './home-attention';
import { ShutdownToolDrain } from './shutdown-tool-drain';
import { FileMemory } from './file-memory';
import { MEMORY_SETUP_FAILURE, MemoryDaydream } from './memory-daydream';
import { HomeAttentionLog } from './home-attention-log';
import { StorageRetentionDaemon } from './storage-gc';
import { HomeAttentionSources } from './home-attention-sources';
import { HomeTodoTimers } from './home-todo';
import { SessionReferences } from './session-references';
import * as releaseGuidance from './release-guidance';
import { NOTE_UI_GUIDE, authoringGuide, registerWorkbenchPolicy } from './agent-policy';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-storage';
import type {} from '@deepseek-ai/dsh-host-webserver';
import type {} from '@deepseek-ai/dsh-client-connection';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-skill';
import z from '@deepseek-ai/schemastery';
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CoreStore } from './core/store';
import { SqliteRecordStorage } from './core/sqlite-record-storage';
import { recordStoragePath } from './core/record-storage-path';
import { ExecutionStore } from './core/execution-store';
import { ScheduleEngine } from './core/scheduler';
import { recoverNativeScheduleExecution } from './execution/schedule-native';
import { recoverManagedScheduleExecution } from './execution/schedule-managed';
import { executeScheduleTarget } from './execution/schedule-target';
import { dispatchWithFeedback, renderWorkbenchToolResult } from './tool-feedback';
import { homeConversationToolInput } from './home-conversation-tool-input';
import { ToolPreviewImages } from './tool-preview-images';
import { requireSameDesktop } from './note-control';
import { HttpError } from './http/status-error';
import { HarnessAdapter } from './harness';
import { recordUsageHostStart, recordUsageHostStop, startUsageHostHeartbeat } from './usage-history-host';
import { UsageHostStopReason } from './usage-history-stop-reason';
import { installModelAttemptTiming, pruneModelAttemptTimings } from './usage-history-model-timing';
import { Workbench } from './service';
import { clean, isObject } from './service-helpers';
import { WorkbenchHttp } from './http';
import { PreviewManager } from './preview';
import { NoteIntegration } from './notes';
import { compactChecker } from './runtime/compact-check';
import { DesktopNotifications, desktopNotificationDelivery } from './desktop-notifications';
import { CollaborationContext } from './collaboration-context';
import type { ExecutionStoreOptions } from './core/execution-store';
import { ensureDefaultConversationPermission, rememberConversationPermission, type PermissionMemoryContext } from './permission-memory';
import { validateOwnerPreview } from './remote-access/owner-preview';
import { PreviewConnections } from './remote-access/preview-connections';
import { watchSharedPreviews } from './remote-access/shared-preview-links';
import { previewTransport } from './remote-access/preview-transport';
import { RemoteAccessError } from '../sdk/remote-access/src';
import { optionalTunnelError } from './remote-access/optional-tunnel-error';
import { RemoteConnection } from './remote-access/connection';
import { RelayEnrollment } from './remote-access/relay-enrollment';
import { relayEnrollmentRepository } from './remote-access/core-repository';
import { approveWorkbenchOperation, approveExternalWorkbenchOperation } from './workbench-approval';
import { installModelRetry } from './model-retry';
import { ProviderHealthProbes } from './provider-health';
import { ProviderHealthNotices } from './provider-health-notices';
import { daydreamAdmissionBlock } from './provider-health-admission';
import { complete } from './inference';

export const name = 'workbench';
export const inject = ['connection', 'webServer', 'storage', 'storage.backend.sqlite', 'sessionController', 'sessionQuery', 'sessionPersistence', 'sessionProjections', 'agentDefaultModel', 'agentPresets', 'workspaceRegistry', 'subagents', 'subprocess', 'sandbox', 'sandboxPolicy', 'fs', 'agents', 'sessions', 'tools', 'attachments', 'fileUploads', 'systemPrompt', 'skills', 'approval', 'userQuestions', 'llm', 'credentials', ...(process.env.WORKA_DESKTOP === '1' ? ['clientModules', 'loader'] : [])];
type ExecutionStorageOption = 'maxInputBytes' | 'maxResultBytes' | 'maxMetadataBytes' | 'maxPayloadBytes' | 'payloadTtlMs' | 'maxMetadataRows' | 'maxActiveRows' | 'maxReceipts' | 'maxDetailBytes' | 'maxQueue' | 'maxQueueBytes' | 'maxCriticalQueue' | 'maxCriticalQueueBytes';
export type ExecutionStorageConfig = Partial<Pick<ExecutionStoreOptions, ExecutionStorageOption>>;
export interface Config { desktopSourcesRoot?: string; dataRoot: string; workspaceRoot: string; bunPath: string; remoteConnectionBinary?: string; tickIntervalMs?: number; desktopNotifications?: boolean; maxExecutions?: number; stateStoragePath?: string; trustedHosts?: string[]; executionStorage?: ExecutionStorageConfig }
export const Config: z<Config> = z.object({ desktopSourcesRoot: z.string(), dataRoot: z.string().required(), workspaceRoot: z.string().required(), bunPath: z.string().default('bun'), remoteConnectionBinary: z.string(), tickIntervalMs: z.number().default(1000), desktopNotifications: z.boolean().default(false), maxExecutions: z.number().default(1000), stateStoragePath: z.string(), trustedHosts: z.array(String).default([]), executionStorage: z.object({
  maxInputBytes: z.number(), maxResultBytes: z.number(), maxMetadataBytes: z.number(), maxPayloadBytes: z.number(), payloadTtlMs: z.number(), maxMetadataRows: z.number(), maxActiveRows: z.number(), maxReceipts: z.number(), maxDetailBytes: z.number(), maxQueue: z.number(), maxQueueBytes: z.number(), maxCriticalQueue: z.number(), maxCriticalQueueBytes: z.number(),
}) });

function trustedHostsFor(config: Config): string[] {
  const env = (process.env.WORKBENCH_TRUSTED_HOSTS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  return [...new Set([...(config.trustedHosts ?? []), ...env])];
}

/** Optional distribution composition, never caller-supplied authorization. */
export interface WorkbenchComposition {
  registerPresets?: (ctx: Context) => AsyncIterable<() => unknown>;
  developmentMarket?: { market: import('./market/settings').MarketSettings; hosts: import('./github-repository').GitHubHost[] };
}

/** Load beside existing Harness services; every owned registration is disposable. */
export async function apply(ctx: Context, config: Config, composition: WorkbenchComposition = {}) {
  const bootedAt = Date.now();
  const resources = new ResourceScope();
  ctx.effect(() => () => resources.close(), 'workbench resources');
  const diagnostics = process.env.WORKA_DIAGNOSTICS_ONLY === '1';
  if (diagnostics) resources.defer('native', 'diagnostic model admission', installDiagnosticModelGuard(ctx));
  resources.defer('native', 'Codex model metadata', allowUnlistedCodexModels(ctx));
  let closing = false;
  let cloudReady = false;
  let cloudControl: CloudControl | undefined;
  resources.defer('stop', 'admission', () => { closing = true; });
  let memorySetup: Promise<void> | undefined;
  resources.defer('setup', 'memory setup', () => memorySetup);
  try {
  // Older App bundles keep their original patch; initialize from this existing entry too.
  if (process.env.WORKA_DESKTOP === '1' && composition.registerPresets) for await (const dispose of composition.registerPresets(ctx))
    resources.defer('native', 'Relay preset declaration', dispose);
  const dataRoot = resolve(config.dataRoot);
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const updateStartup = await DesktopUpdateStartup.pending(packageRoot);
  let businessReady = false;
  let resolveBusinessReady!: () => void;
  const businessReadyGate = new Promise<void>(resolve => { resolveBusinessReady = resolve; });
  const deferredStartup: Array<() => Promise<unknown>> = [];
  const startWhenCommitted = async (operation: () => Promise<unknown>) => {
    if (diagnostics) return;
    if (updateStartup) deferredStartup.push(operation); else await operation();
  };
  resources.defer('stop', 'update startup admission', () => updateStartup?.close());
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  // Authoritative Worka path, independent of another plugin's storage backend.
  const stateStoragePath = await recordStoragePath(dataRoot, config.stateStoragePath);
  const executionStore = new ExecutionStore({
    ...(config.executionStorage ?? {}),
    path: resolve(dataRoot, 'executions.sqlite'),
    workerPath: resolve(dirname(fileURLToPath(import.meta.url)), 'execution-worker.js'),
  });
  resources.defer('execution', 'execution store', () => executionStore.close());
  await executionStore.ready;
  // This worker is the only owner of Worka's record writes. Other DSH units
  // may share the physical SQLite file, but no legacy KV unit is opened here.
  const unit = new SqliteRecordStorage({
    path: stateStoragePath,
    workerPath: resolve(dirname(fileURLToPath(import.meta.url)), 'record-worker.js'),
  });
  let workbench: Workbench | undefined;
  const core = new CoreStore(unit, { onSubscriberError: error => ctx.logger.error(String(error)), executionRetention: { maxExecutions: config.maxExecutions }, executionStore, onSlowWrite: write => workbench?.slowWrites.report(write) });
  resources.defer('storage', 'core store', () => core.close());
  await core.ready;
  // Observability cannot block a working host. A missing receipt is preferable
  // to preventing startup, and every persisted field stays content-free.
  const usageStopReason = new UsageHostStopReason(process);
  resources.defer('stop', 'usage signal observers', () => usageStopReason.close());
  let usageHostId: string | undefined;
  try {
    const packageInfo: unknown = JSON.parse(await readFile(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
    const version = packageInfo && typeof packageInfo === 'object' && 'version' in packageInfo && typeof packageInfo.version === 'string'
      ? packageInfo.version : undefined;
    // Hash the loaded entry, not its path. Equal builds have equal aliases
    // within an export even when no deployment supplies WORKA_BUILD_ID.
    const buildId = process.env.WORKA_BUILD_ID || await readFile(fileURLToPath(import.meta.url))
      .then(bytes => createHash('sha256').update(bytes).digest('hex')).catch(() => undefined);
    usageHostId = await recordUsageHostStart(core, { at: bootedAt, version, platform: process.platform,
      desktop: process.env.WORKA_DESKTOP === '1', buildId, updateStartup: Boolean(updateStartup) });
  } catch (error) { ctx.logger.warn('Usage host start recording unavailable: ' + String(error)); }
  if (usageHostId) {
    const stopHeartbeat = startUsageHostHeartbeat(core, usageHostId);
    resources.defer('stop', 'usage host stop', async () => {
      await stopHeartbeat();
      await recordUsageHostStop(core, usageHostId!, usageStopReason.value).catch(error => ctx.logger.warn('Usage host stop recording unavailable: ' + String(error)));
    });
  }
  // Any one-time format/index backup has finished before compaction mutates the file.
  await enableStateAutoVacuum(stateStoragePath);
  let http: WorkbenchHttp | undefined;
  let inputNotifications: NativeInputNotifications | undefined;
  const native = new HarnessAdapter(ctx, id => workbench?.sessionIds.has(id) ?? false, () => {
    core.dependencies.source('native');
    inputNotifications?.changed();
  },async sessionId => {
    const purpose = (await core.getSession(sessionId))?.value.purpose;
    return purpose === 'recommendation' || purpose === 'daydream';
  });
  native.setHomeNotebookStore(core);
  native.bindLocalSafeRoot(dataRoot);
  resources.defer('native', 'native waiters', () => native.close());
  const shutdownTools = new ShutdownToolDrain();
  resources.defer('observers', 'native tool boundaries', ctx.on('session/event', (session, event) => {
    if (native.owns(session.id)) shutdownTools.observe(String(session.id), event);
  }));
  resources.defer('grace', 'running native tools', () => shutdownTools.wait());
  // Observe only native committed attempts; timing must never block the model loop.
  resources.defer('observers', 'usage model attempt timing', installModelAttemptTiming(ctx, core, id => native.owns(id)));
  void pruneModelAttemptTimings(core).catch(error => ctx.logger.warn('Usage model timing retention unavailable: ' + String(error)));
  resources.defer('observers', 'native conversation titles', ctx.on('session/event', (session, event) => {
    if (event.type === 'session/title' && native.owns(session.id)) {
      void core.projectNativeSessionTitle(session.id, event.data.title, event.data.source.kind)
        .catch(error => ctx.logger.warn(`Unable to project conversation title: ${String(error)}`));
    }
  }));
  workbench = new Workbench(core, native, dataRoot, resolve(config.workspaceRoot), { bunPath: config.bunPath, desktopSourcesRoot: config.desktopSourcesRoot, developmentMarket: composition.developmentMarket });
  inputNotifications = new NativeInputNotifications(core,native,workbench.narrator,error=>ctx.logger.error(String(error)));
  resources.defer('observers','native input notifications',()=>inputNotifications!.close());
  resources.defer('observers', 'session reference context', installSessionReferenceStep(ctx, {
    core, native,
    discoverSession: (agent, messages, signal) => discoverSessionReferenceChild({ core,
      nativeSession: id => ctx.sessions.get(id as SessionId),
      discoverChild: (parentId, childId, abort) => workbench.sessions.discoverChild(parentId, childId, abort),
    }, agent.session, messages, signal),
    input: (sessionId, message) => resolveReferenceInput(core, sessionId, message),
    prepare: (sessionId, content, locale) => workbench.prepareSessionReferences(sessionId, content, locale),
  }));
  const providerHealth = workbench.providerHealth;
  resources.defer('stop', 'model retry', installModelRetry(ctx, id => workbench?.sessionIds.has(id) ?? false, {}, providerHealth));
  const providerProbes = new ProviderHealthProbes(core, providerHealth, async (provider, model, signal, reasoningEffort) => {
    await complete(native.llm, { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }, 'Reply OK.', AbortSignal.any([signal, AbortSignal.timeout(20_000)]), 'workbench/provider-health-probe');
  }, error => native.logger.warn(`Provider health probe: ${String(error)}`));
  resources.defer('stop', 'provider probes', () => providerProbes.close());
  const providerNotices = new ProviderHealthNotices(core, error => ctx.logger.warn(`Provider health notice: ${String(error)}`));
  resources.defer('stop', 'provider notices', () => providerNotices.close());
  resources.defer('stop', 'object agent admission', () => workbench.objectAgents.beginClose());
  resources.defer('connections', 'object agents', () => workbench.objectAgents.close());
  resources.defer('ingress', 'native mobile admission', () => workbench.nativeMobile.close());
  resources.defer('ingress', 'remote access authority', () => workbench.remoteAccess.close());
  await workbench.remoteAccess.ready;
  resources.defer('stop', 'reference submission admission', () => workbench.referenceSubmissions.beginClose());
  // Drain admission receipts while both native sessions and reference assets remain available.
  resources.defer('connections', 'record message outcomes', () => workbench.recordMessages.close());
  resources.defer('connections', 'reference submissions', () => workbench.referenceSubmissions.close());
  resources.defer('work', 'reference image uploads', () => workbench.referenceImages.close());
  // A replay copy (scripts/replay.ts) writes only to itself: actions refuse
  // anything reaching outside the copy, and no schedule, preview, setup
  // callback, update check, archive sync or desktop notification starts. Link
  // watches, restart recovery and the event log operate on the copy's own data.
  const replay = workbench.replay = process.env.WORKA_REPLAY === '1';
  if (!replay && !diagnostics) workbench.skillCoordinator.deferUntilStarted();
  resources.defer('work', 'run narration', () => workbench.narrator.close());
  resources.defer('extensions', 'note skills', registerNoteSkills(ctx, core, workbench.contracts, dataRoot));
  ctx.inject(['settings'], settingsCtx => {
    const permissionCtx = settingsCtx as unknown as PermissionMemoryContext;
    rememberConversationPermission(permissionCtx);
    void ensureDefaultConversationPermission(permissionCtx).catch(error => {
      if (!closing) ctx.logger.warn(`默认权限初始化未完成：${String(error)}`);
    });
  });
  resources.defer('stop', 'market publishing', () => workbench.marketPublisher.close());
  resources.defer('stop', 'note market', () => workbench.market.close());
  resources.defer('stop', 'updates', () => workbench.updates.close());
  resources.defer('stop', 'command admission', () => workbench.commands.beginClose());
  resources.defer('cancel', 'commands', () => workbench.commands.close());
  if (!diagnostics) await workbench.commands.recover();
  resources.defer('cancel', 'inference cancellation', () => workbench.inference.close());
  resources.defer('stop', 'session event watches', () => workbench.sessionEvents.close());
  resources.defer('stop', 'skill connection admission', () => workbench.skillCoordinator.beginClose());
  resources.defer('connections', 'skill coordinator', () => workbench.skillCoordinator.close());
  resources.defer('connections', 'skill event inbox', () => workbench.skillInbox.close());
  resources.defer('extensions', 'extensions', () => workbench.extensions.close());
  resources.defer('extensions', 'external synchronizers', () => workbench.synchronizers.close());
  resources.defer('work', 'native work', () => Promise.allSettled(workbench.work.values()));
  const stopHomeReplyTurns = native.onTurnEnd(sessionId => {
    void workbench.sessions.reconcileHomeReplySession(sessionId).catch(error => ctx.logger.warn(`Home reply reconciliation failed: ${String(error)}`));
  });
  resources.defer('stop', 'Home reply retries', async () => { stopHomeReplyTurns(); await workbench.sessions.stopHomeReplies(); });
  // Roll back imports while the native loader and extension providers are still live.
  resources.defer('stop', 'desktop imports', () => workbench.desktopTemplates.close());
  resources.defer('cancel', 'native cancellation', async () => {
    let cursor: string | undefined;
    const failures: unknown[] = [];
    do {
      const page = await core.queryExecutionMeta({ activeOnly: true, limit: 100, cursor });
      for (const row of page.rows) if (workbench.work.has(row.key) && row.value.sessionId) {
        if (row.value.status === 'cancel-requested') continue; // An explicit user stop is not resumable.
        try { await core.updateExecution(row.key, { hostInterrupted: true }, {expectedRevision:row.revision}); }
        catch (error) { failures.push(error); continue; }
        try { await native.cancel(row.value.sessionId); }
        catch (error) { failures.push(error); }
      }
      cursor = page.nextCursor;
    } while (cursor);
    workbench.sessions.abortRetries();
    if (failures.length) throw new AggregateError(failures, 'Native cancellation failed');
  });
  const modelSwitches = new SessionModelSwitch({core, native, dataRoot, sessionIds:workbench.sessionIds,
    lifecycle:workbench.notePorts.sessionLifecycle,
    referenceWrites:(from,to) => from.desktopId && to.desktopId
      ? workbench.conversationReferences.continuationWrites({desktopId:from.desktopId,sessionId:from.id},{desktopId:to.desktopId,sessionId:to.id})
      : Promise.resolve([]),
  });
  const removeModelRouting = modelSwitches.install();
  workbench.modelSwitches = modelSwitches;
  resources.defer('stop', 'model switching', async () => { await modelSwitches.close(); removeModelRouting(); });
  resources.defer('work', 'conversation titles', () => workbench.sessions.drainTitleRefreshes());
  await workbench.initialize();
  await workbench.desktopTemplates.sources.restore();
  // Native pending callbacks do not survive a process restart. Old input
  // notifications must not lead to a question the user can no longer answer.
  const inputRestore = inputNotifications.restore(workbench.sessionIds).catch(error => {
    if (!closing) ctx.logger.warn(`原生问题通知恢复未完成：${String(error)}`);
  });
  // Native shutdown aborts the reads before this task is joined.
  resources.defer('work', 'native input restoration', () => inputRestore);
  try {
    const reconciled = await reconcileStaleActionNotifications(core);
    if (reconciled.cleared.length) ctx.logger.info(`启动对账：清除 ${reconciled.cleared.length} 条过时通知（${[...new Set(reconciled.cleared.map(item => item.reason))].join('、')}）`);
    const infoHygiene = await reconcileInfoNotifications(core);
    if (infoHygiene.cleared.length || infoHygiene.archived?.length) {
      ctx.logger.info(`启动对账：整理告知通知（清理 ${infoHygiene.cleared.length} 条、归档 ${infoHygiene.archived?.length ?? 0} 条）`);
    }
    const archived = await archiveShutdownInterruptedFailures({ core }, { bootedAt });
    if (archived.archived.length) ctx.logger.info(`启动对账：归档 ${archived.archived.length} 个宿主重启打断的失败`);
  } catch (error) {
    // Reconciliation is idempotent; a later startup retries. Startup must not fail on it.
    ctx.logger.warn(`启动对账未完成，下次启动重试：${String(error)}`);
  }
  workbench.previews = new PreviewManager({ core, native, onError: error => ctx.logger.error(String(error)) });
  resources.defer('previews', 'previews', () => workbench.previews?.close());
  if (!replay) await startWhenCommitted(() => workbench.previews!.restore());
  const explicitTunnel=config.remoteConnectionBinary ?? process.env.WORKA_TUNNEL_BINARY;
  const optionalTunnel = !explicitTunnel && process.env.WORKA_DESKTOP_RUNTIME
    ? await import(pathToFileURL(resolve(process.env.WORKA_DESKTOP_RUNTIME, 'bin/optional-package.mjs')).href) as {
      hasOptionalRuntimeBinary(id: string): boolean;
      optionalRuntimeBinaryPath(id: string): string;
      ensureOptionalRuntimeBinary(id: string, options: {signal: AbortSignal; authorize(source: {host:string;owner:string;repo:string}): Promise<{token?:string}>}): Promise<string>;
    } : undefined;
  const hasOptionalTunnel = optionalTunnel?.hasOptionalRuntimeBinary('worka-tunnel') ?? false;
  const tunnelBinary=explicitTunnel ?? (hasOptionalTunnel ? optionalTunnel?.optionalRuntimeBinaryPath('worka-tunnel') : undefined);
  const ensureTunnel=hasOptionalTunnel && optionalTunnel ? async (signal:AbortSignal) => {
    try { return await optionalTunnel.ensureOptionalRuntimeBinary('worka-tunnel', {
      signal, authorize: source => workbench.updates.appAuthorization(source),
    }); } catch (error) { if (signal.aborted) throw error; throw optionalTunnelError(error); }
  } : undefined;
  const tunnelAvailable=!!tunnelBinary&&!replay&&(!!ensureTunnel||await access(resolve(tunnelBinary),fsConstants.X_OK).then(()=>true,()=>false));
  await startWhenCommitted(async () => {
  const remoteConfiguration=new ShareConfiguration({
    read:async()=> (await core.readRecord('remote_access','configuration'))?.value,
    update:async change=>{await core.updateRecord('remote_access','configuration',change)},
  },tunnelAvailable,relayOrigin=>{
    const previews=workbench.previews!;
    const ports={authority:workbench.remoteAccess,watch:(listener:()=>void)=>watchSharedPreviews(core,previews,listener),
      validate:async(noteId:string,target:import('./preview/managed-target').ManagedPreviewTarget,principal:import('../sdk/remote-access/src').RemotePrincipal,signal:AbortSignal)=>{
        if(principal.kind==='owner-device')await validateOwnerPreview(core,previews,noteId,target,principal,signal);
        else {
          await workbench.noteSharing.execute({kind:'preview',noteId,key:target.key},{principal,signal});
          const current=await workbench.noteSharing.resolvePreview(noteId,{key:target.key});
          if(!target.alive()||current.executionId!==target.executionId||current.upstream.origin!==target.upstream.origin)throw new RemoteAccessError('closed','预览已重新启动');
          signal.throwIfAborted();
        }
      },spawn:async(spec:import('@deepseek-ai/dsh-subprocess').SubprocessSpawnSpec)=>{ if (ensureTunnel && spec.signal) await ensureTunnel(spec.signal); return ctx.subprocess.spawn(spec); }};
    const relayPreviews=new PreviewConnections({...ports,create:previewTransport({binary:resolve(tunnelBinary!),directory:resolve(dataRoot,'remote-previews'),relayOrigin},ports)});
    const enrollment=new RelayEnrollment(relayOrigin,relayEnrollmentRepository(core,relayOrigin));
    const connection=new RemoteConnection({binary:resolve(tunnelBinary!),directory:resolve(dataRoot,'remote-connection'),
      relayOrigin,surface:'share'},{authority:workbench.remoteAccess,operations:workbench.noteSharing,enrollment,viewFile:(id,path)=>workbench.viewAsset(id,path),
      publicDirectory:resolve(dirname(fileURLToPath(import.meta.url)),'web','remote'),spawn:async spec=>ctx.subprocess.spawn(spec),ensureBinary:ensureTunnel,
      preview:async(bearer,noteId,selection,signal)=>{
        if(!relayPreviews||!workbench.previews)throw new RemoteAccessError('unavailable','远程预览尚未就绪');
        return relayPreviews.open(noteId,await workbench.noteSharing.resolvePreview(noteId,selection),bearer,signal);
      }});
    return {connection,async close(){
      const results=await Promise.allSettled([relayPreviews.close(),connection.close()]);
      await enrollment.close();
      const errors=results.flatMap(result=>result.status==='rejected'?[result.reason]:[]);
      if(errors.length)throw new AggregateError(errors,'旧共享连接尚未完全关闭');
    }};
  },group=>{workbench.remoteConnection=group?.connection},(()=>{try{return process.env.WORKA_RELAY_ORIGIN?relayAddress(process.env.WORKA_RELAY_ORIGIN):OFFICIAL_RELAY_ORIGIN;}catch{return OFFICIAL_RELAY_ORIGIN;}})());
  workbench.remoteConfiguration=remoteConfiguration;
  resources.defer('ingress','share configuration',()=>remoteConfiguration.close());
  await remoteConfiguration.ready;
  });
  const noteRuntime = new NoteIntegration(workbench.noteRuntimeCapabilities(), resolve(dirname(fileURLToPath(import.meta.url)), '..'), config.bunPath);
  workbench.engine = noteRuntime;
  resources.defer('stop', 'runtime admission', () => workbench.engine?.beginClose?.());
  resources.defer('runtime', 'note runtime', () => workbench.engine?.close());
  const media = new MediaCapabilities({ dataRoot, externalFs: native.externalFs });
  let memorySetupPending = false;
  let memorySetupPaused = false;
  let memorySetupDeferred = false;
  const extensionResumeGate = createExtensionResumeGate(async name => {
    await (workbench.engine as NoteIntegration).resumeExtension(name);
    // A restart may have interrupted a note's verification after its own repair.
    await workbench.continueInitialization(name).catch(error => native.logger.error(`便笺初始化未能继续：${error instanceof Error ? error.message : String(error)}`));
    prepareMemoryReader();
  });
  const prepareMemoryReader = () => {
    if (diagnostics || !businessReady || replay || closing || !workbench.daydream) return;
    if (memorySetupPaused || memorySetupPending) {
      memorySetupDeferred = true;
      return;
    }
    memorySetupPending = true;
    // Optional reader registration can arrive after core startup. It shares
    // the same non-blocking setup/reporting and shutdown tracking as startup.
    memorySetup = workbench.daydream.ensureNote(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
      .then(async () => { const notice = await core.getNotification('memory:note-setup'); if (notice) await core.clearNotification(notice.key, { occurrenceId: notice.value.occurrenceId }); })
      .catch(async error => {
        if (closing) return;
        ctx.logger.error(`记忆资料便笺初始化失败：${String(error)}`);
        await workbench.narrator.internalFailure({}, MEMORY_SETUP_FAILURE, error);
      }).finally(() => {
        memorySetupPending = false;
        if (memorySetupDeferred && !memorySetupPaused && !closing) {
          memorySetupDeferred = false;
          prepareMemoryReader();
        }
      });
  };
  const extensionHost = createExtensionHost(workbench, (workbench.engine as NoteIntegration).host, name =>
    diagnostics ? Promise.resolve() : extensionResumeGate.request(name), media);
  native.bindIsolatedPluginRunner(createIsolatedPluginRunner({
    host: extensionHost,
    core,
    media,
    skills: {
      register: spec => ctx.skills.register(spec),
    },
    cordis: {
      runningAgentIds: () => ctx.agents.list().filter(agent => agent.status === 'running').map(agent => String(agent.id)),
      onAgentStatus: listener => ctx.on('agent/status', ({ agent }) => {
        listener({ id: String(agent.id), status: String(agent.status) });
      }, { global: true }),
      onSessionTurnEvent: listener => ctx.on('session/event', (session, event) => {
        if (event.type !== 'turn/start' && event.type !== 'turn/end') return;
        const turn = event.type === 'turn/start' ? (event.data as { turn?: unknown } | undefined)?.turn : undefined;
        listener({ id: String(session.id) }, { type: event.type, ...(turn !== undefined ? { data: { turn } } : {}) });
      }, { global: true }),
    },
    packageRoot,
  }));
  resources.defer('ingress', 'media capabilities', () => media.close());
  const memory = new FileMemory(dataRoot);
  await memory.initialize();
  const attentionLog = new HomeAttentionLog(core);
  const daydream = new MemoryDaydream(memory, workbench);
  workbench.daydream = daydream;
  resources.defer('stop', 'memory reader setup admission', () => daydream.beginClose());
  resources.defer('setup', 'memory reader setup and reporting', () => daydream.close());
  await daydream.initialize();
  const token = randomBytes(32).toString('hex');
  http = new WorkbenchHttp(workbench, resolve(dirname(fileURLToPath(import.meta.url)), 'web'), token, undefined, origin => ctx.connection.authenticatedUrl(origin), trustedHostsFor(config));
  http.source = cloudWorkspaceSourceFromEnvironment();
  if (http.source?.kind === 'cloud') http.ownerInstanceId = http.source.id;
  http.media = media;
  resources.defer('ingress', 'http', () => http?.close());
  resources.defer('observers', 'query resources', () => workbench.resources.close());
  const themes = new ThemeService(resolve(dataRoot, 'design'), () => http?.publishThemes());
  resources.defer('observers', 'themes', () => themes.close());
  await themes.start(resolve(dirname(fileURLToPath(import.meta.url)), '../design'));
  const liveViewOrigin = () => { try { return ctx.webServer.port ? `http://localhost:${ctx.webServer.port}` : undefined; } catch { return undefined; } };
  http.themes = () => themes.catalog;
  http.viewOrigin = liveViewOrigin;
  if (!replay) await startWhenCommitted(async () => {
    try {
    const remote = await installOwnerAccess({ core, service: workbench, authority: workbench.remoteAccess, nativeMobile: workbench.nativeMobile, onOwner: owner => { workbench.remoteOwnerConnection = owner; }, media, previews:workbench.previews, extensions: workbench.extensions, dataRoot,
      assets: resolve(dirname(fileURLToPath(import.meta.url)), 'web'), binary: tunnelBinary, ensureBinary: ensureTunnel,
      desktopRuntime: process.env.WORKA_DESKTOP === '1' ? process.env.WORKA_DESKTOP_RUNTIME : undefined,
      nativeOrigin: () => `http://127.0.0.1:${ctx.webServer.port}`,
      authenticatedUrl: () => ctx.connection.authenticatedUrl(`http://127.0.0.1:${ctx.webServer.port}`),
      themes: () => themes.catalog, spawn: async spec => ctx.subprocess.spawn(spec),
      cloud: cloudAccessFromEnvironment(),
    });
    resources.defer('ingress', 'owner remote access', () => remote.close());
    } catch (error) {
      // A damaged optional remote identity must not prevent local work. Preserve
      // its durable bytes and show a settings error rather than silently reset it.
      ctx.logger.error(`Owner remote access unavailable: ${String(error)}`);
      const remove = workbench.extensions.register('remote-access', {
        invoke: async () => { throw new Error('电脑连接设置暂不可用，请重新打开 Worka；已有授权未被重置'); },
        close: async () => {},
      });
      resources.defer('ingress', 'unavailable owner settings', remove);
    }
  });
  // Note views live on the `localhost` alias (see WorkbenchHttp); the check reads them like a canvas card.
  noteRuntime.compactCheck = compactChecker(workbench, { viewOrigin: liveViewOrigin, themes: () => themes.catalog });
  const reportScheduleError = (error: unknown) => ctx.logger.error(String(error));
  const scheduler = new ScheduleEngine({
    store: core,
    admissionBlock: async (schedule, manual) => {
      const blocked = await daydreamAdmissionBlock(core, providerHealth, schedule, daydream);
      if (blocked) return blocked;
      const noteId = schedule.value.target.noteId;
      if (!noteId) return;
      const note = await core.getNote(noteId);
      if (!note?.value.codeVersion || !await noteRuntime.admitted(noteId, note.value.codeVersion)) return '便笺后台不可用';
      if (!manual && schedule.value.target.action) {
        const { missingConfigFields, noteConfigRef } = await import('@dsh-workbench/runtime/internal');
        const { requiredConfigFields } = await import('./note-config');
        const required = requiredConfigFields(note.value);
        if (required.length) {
          const cfg = await core.readRecord<Record<string, unknown>>('states', noteConfigRef(noteId));
          if (missingConfigFields(cfg?.value, required).length) return '便笺尚未完成配置';
        }
      }
    },
    onTick: () => noteRuntime.tick(),
    tickIntervalMs: config.tickIntervalMs ?? 1000,
    onError: reportScheduleError,
    isIdempotentTarget: async schedule => Boolean(
      schedule.target.noteId && schedule.target.action
      && isIdempotentNoteAction((await core.getNote(schedule.target.noteId))?.value, schedule.target.action),
    ),
    recoverExecution: async execution => await recoverManagedScheduleExecution(core, noteRuntime.jobs, execution)
      ?? await recoverReminderScheduleExecution(core, execution)
      ?? await recoverNativeScheduleExecution(core, execution),
    execute: (schedule, execution) => executeScheduleTarget(workbench, daydream, schedule, execution, reportScheduleError),
  });
  resources.defer('stop', 'scheduler admission', () => scheduler.stop());
  resources.defer('scheduler', 'scheduler', () => scheduler.close());
  workbench.scheduler = scheduler;
  // Create the collaboration registrar before exposing the tool. Native
  // tool execution may begin as soon as registration returns.
  const collaboration = new CollaborationContext({ ctx, core, memory, connectionContext: async id => skillConnectionContext(await workbench.skillConnections.get(id), workbench.skillSources), componentContext: id => workbench.components.contextForSession(id),
    connectedNoteContext: session => connectedNoteContext(workbench, session),
    objectMap: id => objectTreeMap(workbench, id),
    modelCapacity: id => native.modelContextCapacity(id),
    requestLocale: async (sessionId, requestId) => {
      const execution = await core.getExecution(requestId);
      if (execution?.value.sessionId === sessionId && execution.value.locale) return execution.value.locale;
      const input = execution?.value.input;
      if (execution?.value.sessionId === sessionId && input && typeof input === 'object' && 'locale' in input && typeof input.locale === 'string') return input.locale;
      const session = await core.getSession(sessionId);
      if (session?.value.desktopId) return (await workbench.conversationReferences.submission({ sessionId, desktopId: session.value.desktopId }, requestId))?.locale;
      return undefined;
    },
    replyContext: (sessionId, requestId) => requestHomeReplyContext(core, sessionId, requestId, ref => native.replyContextEvidence(ref)),
    requestLanguageSample: (sessionId, requestId) => delegatedRequestLanguageContext(core, sessionId, requestId, native.requestUserText?.bind(native)),
    seedConnectionMarkdown: async connectionId => {
      const legacyCore = resolve(workbench.skillSources.sessionDirectory(connectionId), 'memory', 'core.md');
      return readFile(legacyCore, 'utf8').catch(() => undefined);
    },
    receivers: noteId => workbench.contracts.actions(noteId),
    noteContext: async note => {
      const names = new Set<string>();
      for (const req of activeExecutableContract(note)?.resources ?? []) {
        const provider = /^extension\.([^.]+)\./.exec(req.name)?.[1];
        if (provider) names.add(provider);
      }
      const config = (await core.readRecord<Record<string, unknown>>('states', `${note.id}:config`))?.value;
      const connections = config?.connections;
      if (connections && typeof connections === 'object' && !Array.isArray(connections)) {
        for (const item of Object.values(connections as Record<string, unknown>)) {
          if (item && typeof item === 'object' && typeof (item as { provider?: unknown }).provider === 'string') {
            names.add((item as { provider: string }).provider);
          }
        }
      }
      return workbench.extensions.contextLinesFor(names);
    },
    recordTarget: (sessionId, noteId) => workbench.focusedRecordTarget(sessionId, noteId),
    defaultProvider: () => { try { return native.defaultModel().provider; } catch { return undefined; } },
    linkHealth: async ids => { const wanted = new Set(ids); return new Map((await workbench.skillConnections.list()).filter(view => wanted.has(view.id)).map(view => [view.id, view.enabled ? 'ok' : 'paused'])); } });
  native.setHomeCodexSession(
    sessionId => collaboration.isFormalHomeSession(sessionId),
    async (sessionId, baseline) => {
      const existing = await core.getSession(sessionId);
      if (!existing || existing.value.codexBaseInstructionsBaseline) return;
      await core.updateSession(sessionId, { codexBaseInstructionsBaseline: baseline }, { expectedRevision: existing.revision }).catch(() => undefined);
    },
  );
  resources.defer('extensions', 'collaboration', () => collaboration.close());
  const sessionNotifications = new SessionNotifications(core, workbench.notePorts.tasks, error => ctx.logger.warn(String(error)));
  await sessionNotifications.start();
  resources.defer('observers', 'session notifications', () => sessionNotifications.close());
  let lifecycleObserverPaused = false;
  const lifecycleObserverWork = new Set<Promise<void>>();
  const bufferedLifecycleChanges: import('./core/types').RecordChange[] = [];
  const trackLifecycleChange = (change: import('./core/types').RecordChange) => {
    if (!workbench!.notePorts.sessionLifecycle.available) return;
    const task = workbench!.notePorts.sessionLifecycle.executionChanged(change)
      .catch(error => ctx.logger.warn(`执行结果通知失败，保留定时核对：${String(error)}`))
      .finally(() => { lifecycleObserverWork.delete(task); });
    lifecycleObserverWork.add(task);
  };
  const unsubscribe = core.subscribe(async event => {
    if (!workbench!.notePorts.sessionLifecycle.available) return;
    if (lifecycleObserverPaused) {
      bufferedLifecycleChanges.push(...event.changes);
      return;
    }
    for (const change of event.changes) trackLifecycleChange(change);
  });
  resources.defer('observers', 'core subscription', unsubscribe);
  const lifecycleToken=process.env.WORKA_CLOUD_LIFECYCLE_TOKEN;
  const allocationId=process.env.WORKA_CLOUD_ALLOCATION_ID;
  if (!!lifecycleToken !== !!allocationId) throw new Error('Incomplete cloud lifecycle identity');
  let activeNativeRequests = 0;
  let nativeIngressPaused = false;
  if (lifecycleToken && allocationId) {
    resources.defer('ingress', 'cloud native connection gate', ctx.on('connection/request' as never, ((_req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next: () => Promise<unknown>) => {
      if (nativeIngressPaused || workbench!.cloudAdmission.gated) {
        res.writeHead(503, { 'Retry-After': '1' });
        res.end('Worka 正在准备休眠，请稍后重试');
        return Promise.resolve();
      }
      activeNativeRequests++;
      let released = false;
      const done = () => { if (!released) { released = true; activeNativeRequests = Math.max(0, activeNativeRequests - 1); } };
      res.once('finish', done);
      res.once('close', done);
      return next();
    }) as never, { prepend: true }));
  }
  const hostNativeAssets = new NativeClientAssets();
  const hostNativeBatches = new NativeBootBatches(hostNativeAssets);
  let hostNativeCookie: Promise<string> | undefined;
  const getHostNativeCookie = (): Promise<string> => {
    return hostNativeCookie ??= (async () => {
      const origin = `http://127.0.0.1:${ctx.webServer.port}`;
      const authUrl = ctx.connection.authenticatedUrl(origin);
      const res = await fetch(authUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      try {
        if (res.status !== 303) throw new Error(`Host native bootstrap status ${res.status}`);
        const cookies = res.headers.getSetCookie().map(v => v.split(';')[0]!);
        if (!cookies.length) throw new Error('Empty host native session cookie');
        return cookies.join('; ');
      } finally { await res.body?.cancel(); }
    })().catch(err => { hostNativeCookie = undefined; throw err; });
  };
  const fetchHostNativeEntry = async (relativeUrl: string, signal: AbortSignal): Promise<string> => {
    const origin = `http://127.0.0.1:${ctx.webServer.port}`;
    const target = new URL(relativeUrl, origin);
    if (target.origin !== origin) throw new Error('Host native batch entry escaped loopback');
    const cookie = await getHostNativeCookie();
    const res = await fetch(target, {
      headers: { host: target.host, origin, cookie, 'accept-encoding': 'identity' },
      signal,
    });
    if (res.status === 401) hostNativeCookie = undefined;
    if (!res.ok) throw new Error(`Host native batch entry failed (${res.status}): ${relativeUrl}`);
    return await res.text();
  };
  const nativeImagesRoute = ctx.webServer.register({ kind: 'prefix', path: '/worka-native-images', handler: (request, response) => {
    const ac = new AbortController();
    response.once('close', () => ac.abort());
    return hostNativeAssets.handle(request, response, ac.signal).then(() => {});
  } });
  const nativeBatchesRoute = ctx.webServer.register({ kind: 'prefix', path: '/worka-native-batches', handler: (request, response) => {
    const ac = new AbortController();
    response.once('close', () => ac.abort());
    return hostNativeBatches.handle(request, response, ac.signal, fetchHostNativeEntry).then(() => {});
  } });
  const nativeBootTap = ctx.webServer.tapIndex(html =>
    hostNativeBatches.rewriteDocument(html, paths => hostNativeBatches.warm(paths, fetchHostNativeEntry)),
  );
  resources.defer('ingress', 'host native batches', () => {
    nativeBootTap();
    nativeBatchesRoute();
    nativeImagesRoute();
    hostNativeBatches.close();
    hostNativeAssets.close();
  });
  const route = ctx.webServer.register({ kind: 'prefix', path: '/workbench', handler: (request, response) => {
    const path = request.url?.split('?')[0];
    if(path==='/workbench/_cloud/control' && cloudControl)return cloudControlHttp(request,response,cloudControl,cloudReady&&!closing);
    if(workbench.cloudAdmission.gated){response.writeHead(503,{'Retry-After':'1'});response.end('Worka 正在准备休眠，请稍后重试');return;}
    const release=workbench.cloudAdmission.acquire();response.once('finish',release);response.once('close',release);
    if (!businessReady && !(request.method === 'GET' && (path === '/workbench/' || /^\/workbench\/[^/]+\.(?:js|css|svg|png|ico)$/.test(path ?? '')))) {
      response.writeHead(503, { 'Retry-After': '1' }); response.end('Worka 正在完成更新，请稍后重试'); return;
    }
    return http!.handle(request, response);
  } });
  resources.defer('ingress', 'http route', route);
  // The page session holds admission while open, like the event stream it replaces.
  const sessionRoute = ctx.webServer.registerUpgrade({ path: '/workbench/session', handler: (request, socket, head) => {
    if (workbench.cloudAdmission.gated || !businessReady) { socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n'); return; }
    const release = workbench.cloudAdmission.acquire(); socket.once('close', release);
    http!.upgrade(request, socket, head);
  } });
  http!.sessionUpgrades = true;
  resources.defer('ingress', 'session route', sessionRoute);
  // Cordis unloads sibling effects concurrently; explicitly own these
  // disposers so policy remains installed until our native work has drained.
  ctx.effect(function* (): Generator<() => unknown, void, void> {
    const toolSchemas = installAgentToolSchemas(ctx, core);
    yield toolSchemas;
    resources.defer('observers', 'agent tool schemas', toolSchemas);
    const fileGuard = installAgentFileGuard(ctx, core);
    yield fileGuard;
    resources.defer('observers', 'agent file authorization', fileGuard);
    const readTree = installObjectReadTools(ctx, workbench);
    yield readTree;
    resources.defer('observers', 'object read tree', readTree);
    yield ctx.on('tools/pre-execute', async (exec, next) => {
    exec.signal.throwIfAborted();
    if (closing) return { kind: 'deny', reason: 'Worka 正在关闭，不能开始新的工具调用' };
    if (!businessReady && !updateStartup && !closing) {
      await Promise.race([
        businessReadyGate,
        new Promise(resolve => { const t = setTimeout(resolve, 3_000); t.unref?.(); exec.signal.addEventListener('abort', () => { clearTimeout(t); resolve(undefined); }, { once: true }); }),
      ]);
      exec.signal.throwIfAborted();
    }
    if (!businessReady) return { kind: 'deny', reason: 'Worka 正在完成更新，请稍后重试', info: { name: 'WorkaUpdateInProgress', code: 'WORKA_UPDATE_IN_PROGRESS' } };
    if (workbench.cloudAdmission.gated) return {kind:'deny',reason:'Worka 正在准备休眠，请稍后重试'};
    const reason = await agentToolDenial(core, exec.agent?.id, exec.name, exec.arguments, id => (id === exec.agent?.id ? exec.agent : ctx.agents.list().find(agent => agent.id === id))?.session.header?.parentSession);
    if (reason) return { kind: 'deny', reason };
    if (closing) return { kind: 'deny', reason: 'Worka 正在关闭，不能开始新的工具调用' };
    if(workbench.cloudAdmission.gated)return {kind:'deny',reason:'Worka 正在准备休眠，请稍后重试'};
    const release=workbench.cloudAdmission.acquire();
    try{return await next();}finally{release();}
  });
    yield async () => {
      try { await resources.close(); }
      catch (error) { ctx.logger.error(error); } // Still release nested hooks after a failed drain.
    };
  }, 'native authorization lifetime');
  const previewImages = new ToolPreviewImages(dataRoot, ctx.attachments);
  const tool = ctx.tools.register({ name: 'workbench', description: '操作 Worka 工作台：便笺、页面导航、通知、状态、动作、连线、计划和便笺代码。{method:"workbench.help",input:{method?}} 列出当前调用方可用的公开方法与参数（传 method 可单查一项）；调用出错时结果会附上该方法的用法。', parameters: { type: 'object', properties: { method: { type: 'string', description: '方法名，如 note.create' }, input: { type: 'object', additionalProperties: true, description: '该方法的参数' } }, required: ['method', 'input'], additionalProperties: false }, output: { schema: {}, render: (_args, value) => renderWorkbenchToolResult(value) }, execute: async (args, exec) => {
    exec.signal.throwIfAborted();
    const { method, input } = args as { method: string; input: Record<string, unknown> };
    if (exec.agent) {
      // Native subagents are first seen at tool dispatch time. Register the
      // immutable header parent and inherit only explicit Workbench bindings
      // before dispatch so service callers carry the same connection chain.
      await collaboration.registerAgent(exec.agent);
      workbench.sessionIds.add(exec.agent.id);
    }
    // Sandbox mode may change between calls; never persist it as an inherited grant.
    if (exec.agent) {
      const { readOnlyWorkbenchDenial } = await import('./agent-runtime');
      const denial = readOnlyWorkbenchDenial(ctx.sandboxPolicy.resolve({session:exec.agent.session}).mode === 'read-only', method, input);
      if (denial) return {ok:false, error:denial};
    }
    const caller = { kind: 'agent' as const, sessionId: exec.agent?.id, toolCallId: exec.callId, requestId: collaboration.requestId(exec.agent?.id),
      ...(exec.agent ? { approve: (reason: string, toolName = 'workbench.proposal.apply') =>
        approveWorkbenchOperation(ctx, { agent: exec.agent!, toolName, callId: exec.callId, reason, signal: exec.signal }),
        approveEffect: (reason: string, toolName = 'workbench.external-effect') =>
          approveExternalWorkbenchOperation(ctx, { agent: exec.agent!, toolName, callId: exec.callId, reason, signal: exec.signal }) } : {}),
    };
    const toolInput = await homeConversationToolInput(core, exec.agent?.id, method, input);
    const result = clean(await dispatchWithFeedback(workbench, method, toolInput, caller, exec.signal));
    // Only image-bearing methods need post-dispatch transport work.
    if (!exec.agent || !['code.save', 'code.activate', 'note.preview', 'skill.instantiate'].includes(method)) return result;
    // Samples need no access to live records. Only activated-note images
    // check the desktop boundary without requesting approval.
    const activated = method === 'code.activate' || method === 'skill.instantiate';
    return previewImages.attach(method, input, result, exec.agent.id, activated ? async noteId => {
      const note = (await core.getNote(noteId))?.value;
      try { await requireSameDesktop(core, caller, note?.desktopId); return true; }
      catch (error) { if (error instanceof HttpError && error.status === 403) return false; throw error; }
    } : undefined);
  } });
  resources.defer('ingress', 'workbench tool', tool);
  const skillPath = resolve(dirname(fileURLToPath(import.meta.url)), '../skills/workbench/SKILL.md');
  const skill = ctx.skills.register({ name: 'workbench', description: '从 GitHub 地址添加发布便笺或安装独立宿主插件；创建和维护跨会话便笺、共享状态、React 界面与后台工作', source: 'bundled', content: (await readFile(skillPath, 'utf8')).replace(/^---[\s\S]*?---\s*/, ''), path: skillPath, resourceBase: { kind: 'directory', path: dirname(skillPath) } });
  resources.defer('ingress', 'workbench skill', skill);
  const prompt = registerWorkbenchPolicy(ctx, context => ({
    authoring: releaseGuidance.guidancePath('playbooks/authoring.md'), ui: NOTE_UI_GUIDE, design: resolve(dataRoot, 'design/index.md'),
  }), { omitForAgent: sessionId => collaboration.isActiveHome(sessionId) || collaboration.isActiveConnection(sessionId) });
  const guidance = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const sessionId = context.agent?.id;
    const requestId = collaboration.requestId(sessionId);
    const request = requestId ? await core.getExecution(requestId) : undefined;
    const input = request?.value.sessionId === sessionId && isObject(request?.value.input) ? request.value.input : undefined;
    const run = input && isObject(input.agentRun) ? input.agentRun : undefined;
    const selectedFiles = run && Array.isArray(run.contextFiles) ? run.contextFiles.filter((path): path is string => typeof path === 'string') : [];
    const capacity = sessionId ? await native.modelContextCapacity(sessionId).catch(() => undefined) : undefined;
    const budget = contextSoftBudget(capacity);
    const selected = await releaseGuidance.selectedGuidance(selectedFiles, budget);
    context.signal?.throwIfAborted();
    const text = selected ? `本次显式选择的指导资料（不改变授权）：\n${selected}` : undefined;
    if (text) assembly.contexts.push({ name: `workbench:guidance:${sessionId ?? 'unbound'}`, text });
    return next();
  });
  resources.defer('observers', 'platform guidance', guidance);
  resources.defer('ingress', 'workbench prompt', prompt);
  resources.defer('native', 'native reminder restrictions', restrictNativeReminders(ctx));
  await collaboration.start();
  resources.defer('stop', 'components', () => workbench.components.close());
  resources.defer('stop', 'workbench layout', () => workbench.workbenchLayout.close());
  await writeFileAtomic(resolve(dataRoot, 'connection.json'), JSON.stringify({ url: `http://127.0.0.1:${ctx.webServer.port}/workbench/api`, token, protocolVersion: WORKA_PROTOCOL_VERSION, runtimeRoot: packageRoot }), { mode: 0o600 });
  await writeFile(resolve(dataRoot, 'authoring.md'), authoringGuide(await readFile(resolve(dirname(fileURLToPath(import.meta.url)), '../AUTHORING.md'), 'utf8'), resolve(dirname(fileURLToPath(import.meta.url)), '..')));
  const desktopNotifications = new DesktopNotifications({
    core,
    native,
    workspaceRoot: resolve(config.workspaceRoot),
    enabled: config.desktopNotifications === true,
    deliver: desktopNotificationDelivery(process.env.WORKA_DESKTOP_NOTIFICATION_BRIDGE, process.send ? (message, done) => process.send!(message, done) : undefined),
    isPresent: (desktopId, sessionId) => workbench.attention?.isSessionPresent(desktopId, sessionId) ?? false,
    log: message => ctx.logger.error(message),
  });
  resources.defer('stop', 'desktop notifications', () => desktopNotifications.close());
  // Restored setup callbacks can launch agents immediately. Register their
  // tool and authoring context before allowing background work to resume.
  // Backends inject this interface while restoring. Provide it before notes
  // acquire their background resources, or their first activation can fail.
  ctx.provide('worka', bindExtensionHostRegistration(extensionHost, ctx));
  await workbench.updates.initialize(packageRoot);
  // Reconcile deleted notes and interrupted activation claims before any saved provider can resume.
  if (!replay) await workbench.providerDependencies?.recover();
  // Embedded desktop backends are restored even in diagnostic startup, never replay.
  if (!replay) await native.restorePluginUpdates(dataRoot, {
    has: name => workbench.extensions.has(name),
    owner: name => workbench.extensions.registrationOwner(name),
    beginReload: names => workbench.extensions.beginReload(names),
    retire: names => workbench.extensions.retire(names),
    prepare: async directory => {
      const {bindPluginRuntimePeers} = await import('./updates/plugin-runtime');
      await bindPluginRuntimePeers(directory, packageRoot);
    },
  });
  const attention = workbench.attention = new HomeAttention(workbench,error => ctx.logger.warn(`Home attention failed: ${String(error)}`));
  resources.defer('stop', 'Home attention admission', () => attention.beginClose());
  // Cancel Daydream before joining daytime work queued on the shared evidence lock.
  resources.defer('runtime', 'Home attention', () => attention.close());
  resources.defer('stop', 'stateless nano turns', () => workbench.nanoTurns.close());
  const sessionReferences = new SessionReferences(dataRoot, core, native);
  workbench.sessionReferences = sessionReferences;
  resources.defer('stop', 'session references', () => sessionReferences.stop());
  await workbench.recordMessages.recover().catch(error=>ctx.logger.warn(`Record message outcome recovery: ${String(error)}`));
  const attentionSources = new HomeAttentionSources(core, native, attentionLog,
    error => ctx.logger.warn(`Home attention event failed: ${String(error)}`),
    event => workbench.recordMessages.recordChanged(event), () => attention.wakeForAction());
  resources.defer('stop', 'Home attention sources', () => attentionSources.close());
  const homeTodoTimers = new HomeTodoTimers(core, Date.now, error => ctx.logger.warn(`Home todo timer failed: ${String(error)}`));
  resources.defer('stop', 'Home todo timers', () => homeTodoTimers.close());
  const storageGc = new StorageRetentionDaemon(
    core,
    sessionId => native.isRunning(sessionId) || native.hasQueuedInput(sessionId) || native.interactions().some(i => i.sessionId === sessionId),
    error => ctx.logger.warn(`Storage retention GC failed: ${String(error)}`),
    undefined,
    undefined,
    async (sessionId, signal) => {
      using src = await native.openUsageHistory(sessionId, signal ?? new AbortController().signal);
      return Number(src.inheritedEventCount);
    },
  );
  resources.defer('stop', 'storage retention gc', () => storageGc.close());
  if (lifecycleToken && allocationId) {
    const quiescence = new CloudQuiescence(workbench.cloudAdmission);
    const engine = workbench.engine as NoteIntegration;
    let schedulerWasRunning = false;
    quiescence.register('note-triggers', { pause: () => engine.invocations.pause(), inspect: () => engine.invocations.parkSnapshot(), resume: () => engine.invocations.resume() });
    quiescence.register('durable-scheduler', { pause: () => { schedulerWasRunning = schedulerWasRunning || scheduler.running; scheduler.stop(); }, inspect: () => scheduler.parkSnapshot(), resume: async () => { if (schedulerWasRunning) { await scheduler.start(); schedulerWasRunning = false; } } });
    quiescence.register('managed-jobs', { pause: () => {}, inspect: () => engine.jobs.parkSnapshot(), resume: () => {} });
    quiescence.register('native-execution', { pause: () => {}, inspect: async () => ({ idle: !native.hasRunningAgents() && !workbench.work.size }), resume: () => {} });
    quiescence.register('resource-upstreams-and-ui', { pause: () => {}, inspect: async () => { const state = workbench.resources.inspect(); return { idle: !state.upstreams && !state.backgroundHolds && !state.subscriptions && !state.displayPages.length }; }, resume: () => {} });
    quiescence.register('local-extension-providers', workbench.extensions.quiescence);
    quiescence.register('native-session-ingress', {
      pause: () => {
        nativeIngressPaused = true;
        native.pauseSessionIngress();
        workbench.sessions.pause();
        workbench.referenceSubmissions.pause();
        workbench.referenceImages.pause();
        workbench.recordMessages.pause();
      },
      inspect: async () => {
        const upgraded = ((ctx.webServer as unknown as { upgradedSockets?: Set<unknown> } | undefined)?.upgradedSockets?.size ?? 0) === 0;
        const liveGateway = ((ctx.get('typertGateway') as { hasLiveClient?: () => boolean } | undefined)?.hasLiveClient?.() ?? false) === false;
        return {
          idle: activeNativeRequests === 0
            && upgraded
            && liveGateway
            && native.isSessionIngressIdle()
            && workbench.sessions.isIdle()
            && workbench.referenceSubmissions.isIdle()
            && workbench.referenceImages.isIdle()
            && workbench.recordMessages.isIdle()
            && sessionReferences.isIdle,
          nextWakeAt: null,
        };
      },
      resume: () => {
        nativeIngressPaused = false;
        native.resumeSessionIngress();
        workbench.sessions.resume();
        workbench.referenceSubmissions.resume();
        workbench.referenceImages.resume();
        workbench.recordMessages.resume();
      },
    });
    quiescence.register('native-plugin-registry', {
      pause: () => native.pausePluginRegistry(),
      inspect: async () => ({ idle: native.isPluginRegistryIdle(packageRoot), nextWakeAt: null }),
      resume: () => native.resumePluginRegistry(),
    });
    quiescence.register('session-event-watch', workbench.sessionEvents.quiescence);
    quiescence.register('skill-connection-coordinator', combineCloudProducers([
      workbench.defaultFollowUp.quiescence,
      workbench.skillCoordinator.quiescence,
    ]));
    quiescence.register('skill-event-inbox', workbench.skillInbox.quiescence);
    quiescence.register('session-notifications', combineCloudProducers([
      { pause: () => sessionNotifications.pause(), inspect: () => sessionNotifications.parkSnapshot(), resume: () => sessionNotifications.resume() },
      { pause: () => inputNotifications!.pause(), inspect: () => inputNotifications!.parkSnapshot(), resume: () => inputNotifications!.resume() },
      { pause: () => desktopNotifications.pause(), inspect: () => desktopNotifications.parkSnapshot(), resume: () => desktopNotifications.resume() },
    ]));
    quiescence.register('note-session-lifecycle-observer', combineCloudProducers([
      {
        pause: () => { lifecycleObserverPaused = true; },
        inspect: async () => ({
          idle: !workbench.notePorts.sessionLifecycle.busy && lifecycleObserverWork.size === 0 && bufferedLifecycleChanges.length === 0,
          nextWakeAt: bufferedLifecycleChanges.length ? Date.now() : null,
        }),
        resume: () => {
          lifecycleObserverPaused = false;
          for (const change of bufferedLifecycleChanges.splice(0)) trackLifecycleChange(change);
        },
      },
      { pause: () => modelSwitches.pause(), inspect: () => modelSwitches.parkSnapshot(), resume: () => modelSwitches.resume() },
    ]));
    quiescence.register('home-attention-sources', combineCloudProducers([
      { pause: () => attentionSources.pause(), inspect: () => attentionSources.parkSnapshot(), resume: () => attentionSources.resume() },
      { pause: () => homeTodoTimers.pause(), inspect: () => homeTodoTimers.parkSnapshot(), resume: () => homeTodoTimers.resume() },
      { pause: () => attention.pause(), inspect: () => attention.parkSnapshot(), resume: () => attention.resume() },
    ]));
    quiescence.register('memory-reader-preparation', combineCloudProducers([
      {
        pause: () => { memorySetupPaused = true; },
        inspect: async () => ({
          idle: !memorySetupPending && !memorySetupDeferred,
          nextWakeAt: memorySetupDeferred ? Date.now() : null,
        }),
        resume: () => {
          memorySetupPaused = false;
          if (memorySetupDeferred && !memorySetupPending && !closing) {
            memorySetupDeferred = false;
            prepareMemoryReader();
          }
        },
      },
      { pause: () => daydream.pause(), inspect: () => daydream.parkSnapshot(), resume: () => daydream.resume() },
    ]));
    quiescence.register('chatbox-recommendations', {
      pause: () => workbench.nanoTurns.pause(),
      inspect: async () => {
        const nano = await workbench.nanoTurns.parkSnapshot();
        return { idle: nano.idle && workbench.suggestions.isIdle, nextWakeAt: nano.nextWakeAt };
      },
      resume: () => workbench.nanoTurns.resume(),
    });
    quiescence.register('update-and-preview-workers', combineCloudProducers([
      { pause: () => workbench.updates.pause(), inspect: () => workbench.updates.parkSnapshot(), resume: () => workbench.updates.resume() },
      { pause: () => workbench.previews!.pause(), inspect: () => workbench.previews!.parkSnapshot(), resume: () => workbench.previews!.resume() },
      { pause: () => storageGc.pause(), inspect: () => storageGc.parkSnapshot(), resume: () => storageGc.resume() },
      { pause: () => providerProbes.pause(), inspect: () => providerProbes.parkSnapshot(), resume: () => providerProbes.resume() },
      { pause: () => providerNotices.pause(), inspect: () => providerNotices.parkSnapshot(), resume: () => providerNotices.resume() },
    ]));
    quiescence.register('core-subscriber-drain', core.quiescence);
    const receive = durableCloudReceiver(core, engine.invocations);
    cloudControl = new CloudControl({
      allocationId,
      token: lifecycleToken,
      receive: async (id, event) => {
        if (!cloudReady) throw new Error('Workspace trigger owners are not restored');
        if (event && !('noteId' in event.source)) throw new Error('Provider event source has no authenticated host binding');
        await receive(id, event);
      },
      prepare: () => quiescence.prepare(),
      resume: () => quiescence.resume(),
    });
  }
  const resumeBusiness = async () => {
  if (closing) return;
  if (diagnostics) {
    await (workbench.engine as NoteIntegration).restore({ setup: false });
    // An explicit isolated-test opt-in resumes only existing update rounds;
    // ordinary diagnostic startup continues to suppress automatic work.
    if (process.env.WORKA_DIAGNOSTICS_RESUME_UPDATES === '1') await workbench.updates.start(packageRoot, { resumeOnly: true });
    businessReady = true;
    resolveBusinessReady();
    sessionReferences.start();
    await updateStartup?.released(true);
    ctx.logger.info('Worka diagnostic startup: views and queries available; automatic work and model calls disabled');
    return;
  }
  for (const operation of deferredStartup) await operation();
  await scheduler.recover();
  await (workbench.engine as NoteIntegration).restore({ setup: !replay });
  await modelSwitches.recover();
  if (!replay) {
    await workbench.updates.start(packageRoot);
  }
  // Building a reference view may install dependencies; it must not hold up
  // the host or the memory scheduler. Shutdown still joins this task.
  prepareMemoryReader();
  if (!replay) {
    await providerNotices.start();
    await providerProbes.start();
    resources.defer('stop', 'default work follow-up', () => workbench.defaultFollowUp.close());
    await workbench.defaultFollowUp.start();
    await workbench.skillInbox.start();
    await workbench.sessionEvents.start();
  }
  if (!replay) {
    // Historical restoration must not replay desktop alerts or hold up the host.
    void inputRestore.then(() => { if (!closing) desktopNotifications.start(); });
  }
  attentionSources.start();
  // Recover overdue wake-ups before the filter can spend its first window on
  // older evidence. The periodic timer then watches subsequent todo changes.
  await homeTodoTimers.start();
  if (!replay) attention.start();
  sessionReferences.start();
  cloudReady=true;
  businessReady = true;
  resolveBusinessReady();
  prepareMemoryReader();
  await extensionResumeGate.open();
  if (!replay) {
    resources.defer('observers', 'bundled extension health', monitorBundledExtensionHealth({
      loader: ctx.get('loader') as import('./bundled-extension-health').LoaderEntriesLike | undefined,
      extensions: workbench.extensions,
      narrator: workbench.narrator,
      onError: message => ctx.logger.error(message),
    }));
  }
  await updateStartup?.released();
  if (!replay) {
    void noteRuntime.recoverOutdatedPublications().catch(error => ctx.logger.warn(`便笺恢复失败：${String(error)}`));
    await workbench.skillCoordinator.start();
    await workbench.recovery.resumeInterruptedUsers();
    await workbench.recovery.resumeHomeReplies();
    await scheduler.start();
    storageGc.start();
  }
  };
  if (!updateStartup) await resumeBusiness();
  else {
    const startup = updateStartup.committed().then(resumeBusiness).catch(error => { if (!closing) ctx.logger.error(`更新后业务恢复失败：${String(error)}`); });
    resources.defer('stop', 'pending business startup', async () => { closing = true; updateStartup.close(); await startup; });
  }
  resources.defer('ingress', 'desktop parent channel', await mountDesktopHost(workbench, () => resources.close(), updateStartup,
    async () => {
      await assertNativeClient(ctx.clientModules, resolve(dirname(fileURLToPath(import.meta.url)), '..'));
      await assertNativePreset(ctx.agentPresets, native.defaultModel().provider);
      assertBundledExtensions(ctx.get('loader') as import('./bundled-extension-health').LoaderEntriesLike | undefined, workbench.extensions);
    }, reason => usageStopReason.setDesktop(reason)));
  ctx.logger.info(`Workbench: http://127.0.0.1:${ctx.webServer.port}/workbench/`);
  } catch (cause) {
    try { await resources.close(); }
    catch (cleanupError) { throw new AggregateError([cause, cleanupError], 'Workbench initialization failed'); }
    finally {
      if (process.env.WORKA_DESKTOP === '1' && process.connected && (cause as NodeJS.ErrnoException | undefined)?.code === 'version-mismatch')
        process.send?.({ channel: 'worka-desktop', type: 'startup-data-incompatible' }, () => {});
    }
    throw cause;
  }
}
