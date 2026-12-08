import {publishTriggerProposal} from './execution/trigger-proposal';
import { CodeEditCoordinator } from './code-edit-coordination';
import { originalUserRequestStartedAt, userOrigin, retainEffectApproval, externalProposal } from './external-actions';
import { prepareNoteDependencies, releaseNoteBuildDependencies, collectNoteDependencies } from './note-dependencies';
import { noteEventChecks } from './note-trigger-events';
import { ProviderDependencyError } from './provider-dependencies';
import { declaredHostRequirements, MissingHostCapabilitiesError } from './host-requirements';
import { noteSdkStatus } from './note-sdk-guidance';
import { commitAuthorSource } from './updates/author-source-commit';
import { captureAuthorBuildInputs } from './note-build-environment';
import { parseNoteBuildLock, assertBusinessLockComplete } from './note-build-lock';
import { publicationHash } from './published-note-source';
import { copyPublishedOutput, readPublishedArtifact, PREBUILT } from './runtime/published-artifact';
import { NoteTriggerRuntime, type NoteInvocation, type InvocationOutcome } from './runtime/triggers';
import { NoteManagedJobs } from './runtime/managed-jobs';
import { admitNoteAction, createNoteActionDispatcher } from './note-action-dispatch';
import { noteCallHost } from './note-call';
import { SerialLanes } from './execution/serial-lanes';
import { NOTE_CAPABILITY_ABI } from '@dsh-workbench/runtime/internal';
import { activeExecutableContract, isIdempotentNoteAction, outdatedPublicationBaseline } from './note-capabilities';
import type { CapabilityRetirement } from './updates/capability-retirement';
import { NOTE_RUNTIME_SCOPE, ownCapabilities, type NoteRuntimeScope } from './application/capabilities';
import { noteConfigReady } from './note-config';
import { noteStateProfile } from './state-profile';
import { commandRequestId } from './resources/command-request';
import { parseNotePublication, readNotePublication } from './note-publication';
import { access, cp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { channel } from 'node:diagnostics_channel';
import { isDeepStrictEqual } from 'node:util';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { NoteRuntimeEngine, type NoteActivationRequest } from './runtime/activation';
import { BunNoteBuilder, type NoteBuildCommand } from './runtime/build';
import { collectNoteBuildOutput } from './runtime/build-process';
import type { RuntimeHost, StoreRef, JsonValue, AccessContext } from './runtime/types';
import { createRuntimeHost, parseStoredResult, spawnValidationWorker } from './runtime/host-adapter';
import { canWriteState } from './runtime/state-access';
import { type CodeState, type CodeMutationResult } from './protocol';
import { type Caller, type CodeEngine } from './application/contracts';
import { clean, text } from './service-helpers';
import { bundledOfficial, cacheOfficialSource } from './updates/official';
import { readInstalledNoteSource, recordInstalledNoteSource, noteSourceCapabilities, resolveInstalledNoteSource } from './updates/publication-source';
import { officialSourceHash, type OfficialArtifact } from './runtime/official-artifacts';
import type { BuildOperation } from './runtime/build-operation';
import { buildTemp } from './runtime/build-temp';
import { unchecked, withoutActivationEvidence, type CompactChecker } from './runtime/compact-check';
import type { CandidateBuild } from './updates/types';
import { validateCandidate } from './updates/validation';
import type { RecordCommitWrite } from './core/types';
import { snapshotSource, sourceFingerprint, sourceTextFiles, type OmittedSourceFile } from './updates/source-tree';
import { containedFile, HttpError } from './http';
import { exactSourceEdits, type SourceTextEdit } from './runtime/source-edits';
import { candidateDirectory, readAuthorCandidate, writeAuthorCandidate } from './runtime/author-candidate';
import { DraftSaveRecoveryError, saveDraftFiles } from './runtime/draft-save';
import { assertNoteDirectoryPortability, assertPortableNoteSources, extractStaticServiceBindings } from './portability-check';
import type { ExecutionReceipt } from './core/execution-store';
import { MANAGED_DEPENDENCIES, measureInstall, watchedInstall } from './build-cache';
import { pinnedBuilds, sealNoteBuild } from '../scripts/app-backup.mjs';

/** Explicit application ports; the composition root is never a dependency. */
export interface NoteIntegrationCapabilities extends NoteRuntimeScope {
  readonly providerDependencies?: Pick<import('./provider-dependencies').ProviderDependencies, 'acquire' | 'restore' | 'settle'>
    & Partial<Pick<import('./provider-dependencies').ProviderDependencies, 'list'>>;
  readonly executionGuidance?: (sessionId: string) => Promise<{path: string; text: string} | undefined>;
  readonly agentTriggers?: import('./agent-triggers').AgentTriggers;
  readonly commands: import('./resources/commands').CommandRegistry;
  readonly core: import('./core/store').CoreStore;
  readonly createNote: (input: Record<string, unknown>, caller: import('./application/contracts').Caller) => ReturnType<typeof import('./note-create').createNote>;
  readonly dataRoot: string;
  readonly decisions?: import('./decision-settings').DecisionSettings;
  readonly desktopSources?: import('./desktop-source-project').DesktopSourceProjects;
  readonly dispatch: import('./application/contracts').ApplicationDispatch;
  readonly extensions: import('./extensions').Extensions;
  readonly infer: import('./inference').Inference['run'];
  readonly inference?: import('./inference').Inference;
  readonly narrator: import('./run-narrator').RunNarrator;
  readonly native: import('./harness').HarnessAdapter;
  readonly note: import('./application/queries').WorkbenchQueries['note'];
  readonly notePorts: import('./note-ports').NotePorts;
  readonly noteFiles: import('./note-files').NoteFileHost;
  readonly prepare: import('./application/sessions').SessionApplication['prepare'];
  readonly previews?: import('./preview').PreviewManager | undefined;
  readonly publishNodeEvent: import('./application/node-events').NodeEvents['publishNodeEvent'];
  readonly reconcile: import('./application/sessions').SessionApplication['reconcile'];
  readonly replay: boolean;
  readonly resources: import('./resources/registry').ResourceRegistry;
  readonly scheduler?: import('./core/scheduler').ScheduleEngine | undefined;
  readonly skillEvents: import('./skill-events').SkillEventJournal;
  readonly skillCalls: import('./skill-connection-calls').SkillConnectionCalls;
  readonly skillConnections: import('./skill-connection-model').SkillConnectionRegistry;
  readonly send: import('./application/sessions').SessionApplication['send'];
  readonly updates: import('./updates/service').Updates;
  readonly work: import('./application/sessions').SessionApplication['work'];
  readonly workspaceRoot: string;
}

// Agent/action results cross the note bridge. Keep each result read finite even
// when the durable payload has been retained for later chunk reads.
const ACTION_RESULT_LIMIT = 64 * 1024;

/** Inside a build directory; `.build` is excluded from build and source fingerprints. */
const AUTHOR_SNAPSHOT = '.build/author';
/** Retained ordinary builds per note, including the active one. */
const RETAINED_BUILDS = 3;

interface ActionReceipt {
  accepted: true;
  executionId: string;
  status: string;
  error?: string;
  detail?: string;
  detailTruncated?: true;
  detailExpired?: true;
  nextOffset?: number;
}

/** Stages author files and binds generated code to the existing workbench service. */
export class NoteIntegration implements CodeEngine {
  readonly host: RuntimeHost;
  readonly engine: NoteRuntimeEngine;
  readonly invocations: NoteTriggerRuntime;
  readonly jobs: NoteManagedJobs;
  private buildErrors = new Map<string, string>();
  private providerRestoreErrors = new Map<string, string>();
  private waitingProviders = new Map<string, string>();
  private validating = new Set<string>();
  private pendingProviderResumes = new Map<string, Set<string>>();
  private setupResumeErrors = new Map<string, string>();
  private resourceHolds = new Map<string, Array<() => void | Promise<void>>>();
  private diagnosticWrites = new Set<Promise<void>>();
  private publicationRecovery?: Promise<void>;
  private closing = false;
  private authorWrites = new SerialLanes();
  private readonly codeEdits = new CodeEditCoordinator(noteId => {
    this.app.core.dependencies.source(`code:${noteId}`); this.onCodeChange(noteId);
  });
  withCodeEdit<T>(noteId: string, editor: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> { return this.codeEdits.run(noteId, editor, operation, signal); }
  private operation(noteId: string): BuildOperation {
    const operation = this.codeEdits.get(noteId)?.operation;
    if (!operation) throw new Error('代码操作缺少执行归属');
    return operation;
  }
  private readonly app: NoteIntegrationCapabilities;
  private readonly configurationJobs = new Map<string, Promise<void>>();
  private readonly configurationDirty = new Set<string>();
  readonly admitted = async (noteId: string, version: string) => {
    const note = (await this.app.core.getNote(noteId))?.value;
    return !!note && note.codeVersion === version && !note.archived && !!note.codeVersion && !note.followingPaused
      && !this.app.replay && await this.app.core.desktopRunnable(note.desktopId) && await noteConfigReady(this.app.core,noteId)
      && (typeof note.activeDirectory !== 'string' || await this.extensionsReady(note.activeDirectory));
  };
  constructor(host: NoteIntegrationCapabilities, readonly packageRoot: string, readonly bunPath: string, private readonly onCodeChange: (noteId: string) => void = () => {}) {
    this.app = ownCapabilities(host, [NOTE_RUNTIME_SCOPE, 'providerDependencies', 'executionGuidance', 'agentTriggers', 'commands', 'core', 'createNote', 'dataRoot', 'decisions', 'desktopSources', 'dispatch', 'extensions', 'infer', 'inference', 'narrator', 'native', 'note', 'notePorts', 'noteFiles', 'prepare', 'previews', 'publishNodeEvent', 'reconcile', 'replay', 'resources', 'scheduler', 'send', 'skillEvents', 'skillCalls', 'skillConnections', 'updates', 'work', 'workspaceRoot']);
    this.host = createRuntimeHost(this.app);
    this.invocations = new NoteTriggerRuntime({core:this.app.core,
      eventChecks:(source,name,receiver)=>noteEventChecks(this.app.core,source,name,receiver),
      resolve: async noteId => {
        const note = (await this.app.core.getNote(noteId))?.value;
        if (!note?.codeVersion) return;
        const contract = activeExecutableContract(note);
        if (!contract) return;
        return {noteId,codeVersion:note.codeVersion,dataVersion:contract.update!.dataVersion,triggers:contract.triggers ?? []};
      },
      admitted: async task => await this.admitted(task.noteId,task.codeVersion) && await admitNoteAction(this.app.core,this.app.skillCalls,task),
      execute: async task => {
        const result = await this.engine.invokeAction(task.noteId,task.target.name,task.input as JsonValue,
          {...task.origin,kind:'system',id:task.id,requestId:task.requestId,userOrigin:task.userOrigin,expectedCodeVersion:task.codeVersion,invocationId:task.id,invocationCause:task.cause});
        return this.jobs.ownedOutcome(task.id,result);
      },
      onProposal: (task,proposal) => publishTriggerProposal(this.app.core,task,proposal).then(() => {}),
      isIdempotent: async task => task.target.kind === 'action' && isIdempotentNoteAction((await this.app.core.getNote(task.noteId))?.value, task.target.name),
      recover: task => this.recoverInvocation(task),
      onError: error => this.app.native.logger.error(String(error)),
    });
    this.jobs = new NoteManagedJobs({core:this.app.core,agent:this.host.agent,invocations:this.invocations,admitted:this.admitted,
      onError:error => this.app.native.logger.error(String(error))});
    this.host.invocations = this.invocations;
    this.host.triggers = this.invocations;
    this.host.jobs = this.jobs;
    this.host.notes.call = noteCallHost(this.app.core,this.app.skillCalls,createNoteActionDispatcher(this.app.core,this.invocations)).call;
    // No env on the worker launch: the host subprocess layer starts children
    // from a scrubbed base (credential-shaped and DSH_* names removed) and
    // merges only explicit entries.  Never spread process.env here.
    this.engine = new NoteRuntimeEngine({ host: this.host, worker: { command: process.execPath, workerEntry: resolve(packageRoot, 'dist/worker.js') }, canEnableSetup: async (id, directory) => this.setupPolicyReady((await this.app.note(id)).value, directory), onDiagnostic: (id, error) => {
      this.queueDiagnostic(id, '便笺代码需要处理', error.message);
    } });
    this.host.lifecycle = { ...this.host.lifecycle, configurationChanged: noteId => this.queueConfiguration(noteId) };
  }
  enqueueAction: import('./note-action-dispatch').NoteActionDispatcher['enqueue'] = (request,checks) => createNoteActionDispatcher(this.app.core,this.invocations).enqueue(request,checks);
  /** Driven by the existing shared host scheduler, never a timer per note. */
  async tick() { if (!this.closing && !this.app.replay) { await this.jobs.tick(); await this.invocations.tick(); } }
  private async recoverInvocation(task: Readonly<NoteInvocation>): Promise<InvocationOutcome | undefined> {
    const note = (await this.app.core.getNote(task.noteId))?.value;
    if (task.ownedTasks !== undefined || task.status === 'waiting') {
      const outcome = await this.jobs.ownedOutcome(task.id,task.result as JsonValue | undefined);
      if (outcome.status === 'unknown' && task.target.kind === 'action' && isIdempotentNoteAction(note, task.target.name))
        return { ...outcome, status: 'failed' };
      return outcome;
    }
    if (task.target.kind === 'action') {
      if (isIdempotentNoteAction(note, task.target.name))
        return { status: 'failed', error: '宿主重启中断了上次幂等动作，后续触发将自动继续' };
      return;
    }
    if (!note || note.codeVersion !== task.codeVersion) return;
    const contract = activeExecutableContract(note);
    if (!contract) return;
    const session = await this.host.documents!.begin({noteId:task.noteId,codeVersion:task.codeVersion,dataVersion:task.dataVersion,
      mode:'mutation',invocationId:task.requestId,operation:{name:task.target.name,input:task.input},collections:contract.model?.collections ?? {}});
    try { if (session.replayed) return {status:'completed',result:session.replayOutput}; }
    finally { session.discard(); }
  }
  private publicationIsCurrent(note: import('./core/types').NoteRecord) {
    return async () => {
      const current = (await this.app.core.getNote(note.id))?.value;
      return !!current && current.codeVersion === note.codeVersion && current.stateRef === note.stateRef
        && current.activeDirectory === note.activeDirectory && current.activeOutput === note.activeOutput
        && current.viewEntry === note.viewEntry && current.actionsEntry === note.actionsEntry
        && isDeepStrictEqual(current.capabilityContract, note.capabilityContract);
    };
  }
  /** `setup: false` restores views and queries without admitting background work. */
  async restore(options: { setup?: boolean } = {}) {
    await collectNoteDependencies(this.app.dataRoot);
    for (const row of await this.app.core.listNotes({ includeArchived: true })) {
      await this.authorWrites.run(row.value.id, async () => {
        if (this.closing) return;
        const note = row.value;
        await this.host.documents!.recoverPublication(note.id);
        if (!note.codeVersion) return;
        if (typeof note.activeDirectory !== 'string' || typeof note.activeOutput !== 'string') return;
        if (!await this.publicationIsCurrent(note)()) return;
        let enableSetup = false;
        let published: ReturnType<typeof activeExecutableContract>;
        try { published = activeExecutableContract(note); }
        catch (error) {
          this.engine.recordPublishedFailure(note.id, note.codeVersion, error);
          if (options.setup === false || note.archived || !note.codePath || !outdatedPublicationBaseline(note))
            this.queueDiagnostic(note.id, '便笺恢复未完成', error instanceof Error ? error.message : String(error));
          return;
        }
        try {
          if (!this.app.replay) await this.app.providerDependencies?.restore(note.id, note.codeVersion, note.activeDirectory);
          this.providerRestoreErrors.delete(note.id);
          enableSetup = options.setup !== false && await this.setupReady(note, note.activeDirectory);
        }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof ProviderDependencyError && error.cause instanceof MissingHostCapabilitiesError) {
            // Bundled providers can register after the note restore pass. Keep the
            // published view available with setup disabled and retry admission when
            // its declared provider arrives, without recording a permanent failure.
            this.waitingProviders.set(note.id, note.codeVersion);
            this.providerRestoreErrors.set(note.id, message);
            enableSetup = false;
          } else if (error instanceof ProviderDependencyError) {
            this.providerRestoreErrors.set(note.id, message);
            this.queueDiagnostic(note.id, '便笺后台恢复失败', message);
          } else {
            this.buildErrors.set(note.id, message);
            this.queueDiagnostic(note.id, '便笺恢复未完成', message);
            return; // One failed note must not prevent the other notes from restoring.
          }
        }
        const activation = { published, isCurrent: this.publicationIsCurrent(note), ...clean({ stateRef: note.stateRef, noteId: note.id, version: note.codeVersion, directory: note.activeDirectory, outputDirectory: note.activeOutput, viewEntry: note.viewEntry, actionsEntry: note.actionsEntry, enableSetup }) };
        const result = await this.engine.restore(activation as never);
        if (result.ok && enableSetup && !this.app.replay) {
          try { await this.resume(note.id); }
          catch (error) { this.queueDiagnostic(note.id, '便笺后台恢复失败', String(error)); }
        }
        // A browser can subscribe before this process-local runtime is restored.
        // The durable code version has not changed, but its query runner has.
        this.app.core.dependencies.source(`code:${note.id}`);
        this.onCodeChange(note.id);
      });
    }
  }
  /** Rebuild verified copies of published source after the host becomes available. */
  recoverOutdatedPublications(): Promise<void> {
    return this.publicationRecovery ??= this.rebuildOutdatedPublications();
  }
  private async rebuildOutdatedPublications() {
    for (const { value: note } of await this.app.core.listNotes()) {
      if (this.closing) return;
      if (!note.codePath || typeof note.activeDirectory !== 'string' || !outdatedPublicationBaseline(note)) continue;
      const activeDirectory = note.activeDirectory;
      const publishedSource = resolve(activeDirectory, AUTHOR_SNAPSHOT);
      const author = note.codePath;
      try {
        await this.withCodeEdit(note.id, 'host', async () => {
          const stillPublished = this.publicationIsCurrent(note);
          if (!await stillPublished()) return;
          const authorVersion = await sourceFingerprint(author);
          const origin = await resolveInstalledNoteSource(note);
          let source = publishedSource, installedSource = origin, keepAuthor = true;
          if (origin?.kind === 'official-note' && await officialSourceHash(publishedSource) === origin.commit) {
            const bundled = await bundledOfficial(this.packageRoot, this.app.dataRoot, origin.template).catch(error => {
              if (error.code !== 'ENOENT') throw error;
              return undefined;
            });
            if (bundled && origin.commit !== bundled.hash) {
              source = bundled.directory;
              installedSource = { ...origin, commit: bundled.hash, sourceHash: bundled.hash };
              keepAuthor = await officialSourceHash(author) !== origin.commit;
            }
          }
          const operation = this.operation(note.id);
          const version = `rebuild-${randomUUID()}`;
          const root = resolve(this.app.dataRoot, 'builds', note.id), directory = resolve(root, version);
          try {
            const sourceVersion = await sourceFingerprint(source);
            const built = await this.buildStaged(source, note.id, version, root, directory, resolve(directory, 'output'),
              operation, sourceVersion, undefined, 'rebuild', activeDirectory);
            await this.authorWrites.run(note.id, async () => {
              if (!await stillPublished()) return;
              await this.commitValidated(note.id, { ...built.candidate!, authorVersion: sourceVersion }, source, authorVersion,
                operation.signal, authorVersion, async () => {
                  if (!await stillPublished()) throw Error('重建期间发布版本已变化');
                }, undefined, { keepAuthor, installedSource });
              this.buildErrors.delete(note.id);
              await this.resolveBuildDiagnostics(note.id);
            });
          } finally {
            await this.discardUnpublishedBuild(note.id, version, directory);
          }
        });
      } catch (error) {
        if (!this.closing && await this.publicationIsCurrent(note)()) {
          this.engine.recordPublishedFailure(note.id, note.codeVersion!, error);
          this.queueDiagnostic(note.id, '便笺恢复未完成', error instanceof Error ? error.message : String(error));
        }
      }
    }
  }
  private async settleProviders(noteId: string) {
    // The note's durable codeVersion is the commit decision; stale claims are recovered on next boot.
    try { await this.app.providerDependencies?.settle(noteId); }
    catch (error) { this.app.native.logger.error(`Provider 引用清理失败，将在重启后恢复：${String(error)}`); }
  }
  private async activateRuntime(input: NoteActivationRequest, options: { allowMissingCapabilities?: boolean } = {}) {
    const acquired = await this.app.providerDependencies?.acquire(
      input.noteId, input.version, input.directory, input.outputDirectory, input.signal,
      options.allowMissingCapabilities ? { allowMissingHostCapabilities: true } : undefined,
    );
    const missingCapabilities = acquired?.missingCapabilities ?? [];
    const enableSetup = missingCapabilities.length ? false : input.enableSetup;
    try {
      const result = await this.engine.activate({ ...input, ...(enableSetup === false ? { enableSetup: false } : {}) });
      if (result.ok && !this.app.replay) {
        this.providerRestoreErrors.delete(input.noteId);
        if (missingCapabilities.length) {
          this.waitingProviders.set(input.noteId, input.version);
        } else {
          this.waitingProviders.delete(input.noteId);
        }
        try {
          await this.releaseNoteProducers(input.noteId);
          if (enableSetup !== false) await this.resume(input.noteId);
        } catch (error) { result.warnings.push(String(error)); }
      }
      return { result, missingCapabilities };
    } finally { await this.settleProviders(input.noteId); }
  }
  private async requiredExtensions(directory: string): Promise<string[]> {
    const capabilities = [...await noteSourceCapabilities(directory)];
    const modelSource = await readFile(resolve(directory, 'model.ts'), 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (modelSource !== undefined) {
      for (const svc of extractStaticServiceBindings(modelSource)) {
        if (!capabilities.includes(svc)) capabilities.push(svc);
      }
    }
    const contents = await readFile(resolve(directory, 'worka-note.json'), 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    const definition = contents === undefined ? undefined : parseNotePublication(JSON.parse(contents));
    const prerequisites = definition?.prerequisites?.map(item => item.name);
    const declared = declaredHostRequirements(capabilities, prerequisites)?.capabilities ?? [];
    const providerPackages = Object.keys(definition?.providers ?? {});
    if (!providerPackages.length || !this.app.providerDependencies?.list) return declared;
    const installed = await this.app.providerDependencies.list();
    const fromProviders = installed
      .filter(item => providerPackages.includes(item.packageName))
      .flatMap(item => item.capabilities);
    return [...new Set([...declared, ...fromProviders])];
  }
  private async extensionsReady(directory: string) {
    return (await this.requiredExtensions(directory)).every(name => this.app.extensions.has(name));
  }
  private async setupPolicyReady(note: { id: string; followingPaused?: boolean; archived?: boolean; codeVersion?: string; desktopId?: string }, directory: string) {
    const extensionsReady = await this.extensionsReady(directory);
    const runnable = await this.app.core.desktopRunnable(note.desktopId);
    // Provider/desktop reads may yield while a user pauses or archives this note.
    const current = (await this.app.note(note.id)).value;
    return extensionsReady && runnable && !this.providerRestoreErrors.has(note.id) && current.desktopId === note.desktopId
      && !!current.codeVersion && !current.followingPaused && !current.archived;
  }
  private async setupReady(note: Parameters<NoteIntegration['setupPolicyReady']>[0], directory: string) {
    return await noteConfigReady(this.app.core, note.id) && await this.setupPolicyReady(note, directory);
  }
  providerRestoreError(noteId: string) {
    return this.engine.getView(noteId).kind === 'custom' ? this.providerRestoreErrors.get(noteId) : undefined;
  }
  async resumeExtension(name: string) {
    for (const { value: note } of await this.app.core.listNotes({includeArchived:true})) {
      try {
        if (this.closing || typeof note.activeDirectory !== 'string') continue;
        if (!(await this.requiredExtensions(note.activeDirectory)).includes(name) || !await this.extensionsReady(note.activeDirectory)) continue;
        if (this.validating.has(note.id)) { this.deferProviderResume(note.id, name); continue; }
        if (this.waitingProviders.get(note.id) === note.codeVersion) {
          if (note.codeVersion && typeof note.activeDirectory === 'string')
            await this.app.providerDependencies?.restore(note.id, note.codeVersion, note.activeDirectory);
          this.waitingProviders.delete(note.id);
          this.providerRestoreErrors.delete(note.id);
          this.app.core.dependencies.source(`code:${note.id}`); this.onCodeChange(note.id);
        }
        if (note.archived || note.followingPaused || !await this.app.core.desktopRunnable(note.desktopId)) continue;
        await this.resume(note.id, () => !this.validating.has(note.id));
        if (this.validating.has(note.id)) this.deferProviderResume(note.id, name);
      } catch (error) {
        const message = `插件 ${name} 已注册，但便笺后台恢复失败：${error instanceof Error ? error.message : String(error)}`;
        this.setupResumeErrors.set(note.id, message);
        this.queueDiagnostic(note.id, '便笺后台恢复失败', message);
      }
    }
  }
  private deferProviderResume(noteId: string, name: string) {
    let names = this.pendingProviderResumes.get(noteId);
    if (!names) this.pendingProviderResumes.set(noteId, names = new Set());
    names.add(name);
  }
  async publishedFailure(noteId: string): Promise<{ version: string; message: string } | undefined> {
    const note = (await this.app.core.getNote(noteId))?.value;
    return note?.codeVersion ? this.engine.getPublishedFailure(noteId, note.codeVersion) : undefined;
  }
  async get(noteId: string): Promise<CodeState> {
    const note = (await this.app.note(noteId)).value;
    const omittedFiles: OmittedSourceFile[] = [];
    const before = note.codePath ? await sourceFingerprint(note.codePath) : undefined;
    const files = note.codePath ? (await sourceTextFiles(note.codePath, file => omittedFiles.push(file))).filter(file => !['.dsh-tailwind.css', '.dsh-tailwind-input.css'].includes(file.path.split('/').at(-1)!)) : [];
    const sourceVersion = note.codePath ? await sourceFingerprint(note.codePath) : undefined;
    if (before !== sourceVersion) throw new Error('读取期间源码已变化，请重试');
    const required = typeof note.activeDirectory === 'string' ? await this.requiredExtensions(note.activeDirectory) : [];
    const missing = required.filter(name => !this.app.extensions.has(name));
    const buildError = this.buildErrors.get(noteId);
    const sourceError = buildError ?? this.engine.getDiagnostic(noteId) ?? this.setupResumeErrors.get(noteId);
    const sourceReady = !this.codeEdits.get(noteId) && !sourceError && !!note.codeVersion;
    const error = sourceError ?? this.providerRestoreErrors.get(noteId) ?? (missing.length ? `缺少插件后台：${missing.join(', ')}；请安装或启用对应插件` : undefined);
    const candidateVersion = note.candidateVersion;
    return clean({ candidateVersion, sourceReady, sdk: noteSdkStatus(note), progress: this.codeEdits.get(noteId)?.operation.progress(), files, directory: note.codePath, ...(omittedFiles.length ? { omittedFiles } : {}), sourceVersion, activeVersion: note.codeVersion, status: this.codeEdits.get(noteId) !== undefined ? 'building' : error ? 'failed' : note.codeVersion ? 'ready' : 'none', diagnostics: error ? [{ level: 'error', message: error }] : [] });
  }
  save(noteId: string, files: { path: string; content: string }[], sourceVersion?: string, deleteFiles: string[] = [], assets: { path: string; content?: Uint8Array; expectedHash: string | null }[] = [], signal?: AbortSignal, edits?: SourceTextEdit[]) {
    return this.withCodeEdit(noteId, 'host', () => this.authorWrites.run(noteId, () => {
      const ownedSignal = this.operation(noteId).signal;
      ownedSignal.throwIfAborted();
      if (this.closing) throw new Error('便笺运行器正在关闭');
      return this.saveFiles(noteId, files, sourceVersion, deleteFiles, assets, ownedSignal, edits);
    }), signal);
  }
  private async saveFiles(noteId: string, files: { path: string; content: string }[], sourceVersion?: string, deleteFiles: string[] = [], assets: { path: string; content?: Uint8Array; expectedHash: string | null }[] = [], signal?: AbortSignal, edits?: SourceTextEdit[]) {
    const note = (await this.app.note(noteId)).value;
    if (!note.codePath) throw new Error('便笺没有作者目录');
    if (sourceVersion && await sourceFingerprint(note.codePath) !== sourceVersion) throw new Error('代码源码已变化，请重新读取后编辑');
    if (!Array.isArray(deleteFiles) || !deleteFiles.every(file => typeof file === 'string')) throw new Error('deleteFiles 必须为路径数组');
    if (deleteFiles.length && !sourceVersion) throw new Error('删除源码需要 sourceVersion');
    if (!Array.isArray(files) || !files.every(file => file && typeof file.content === 'string')) throw new Error('files 必须为文本文件数组');
    if (!Array.isArray(assets) || !assets.every(asset => asset && (asset.content === undefined || asset.content instanceof Uint8Array) && (asset.expectedHash === null || typeof asset.expectedHash === 'string'))) throw new Error('assets 必须为已核验资源数组');
    if (edits !== undefined && files.length) throw new Error('files 与 edits 不能同时提供');
    const changes = edits === undefined ? [...files] : await exactSourceEdits(note.codePath, edits);
    assertPortableNoteSources(changes);
    const modelChange = changes.find(item => item.path === 'model.ts');
    if (modelChange && !changes.some(item => item.path === 'worka-source.json') && !deleteFiles.includes('worka-source.json')) {
      const staticServices = extractStaticServiceBindings(modelChange.content);
      if (staticServices.length > 0) {
        let existingReceipt: Record<string, unknown> = {};
        try {
          existingReceipt = JSON.parse(await readFile(resolve(note.codePath, 'worka-source.json'), 'utf8')) as Record<string, unknown>;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const prevCaps = Array.isArray(existingReceipt.capabilities) ? existingReceipt.capabilities.filter((c): c is string => typeof c === 'string') : [];
        const mergedCaps = [...new Set([...prevCaps, ...staticServices])].sort();
        if (JSON.stringify(prevCaps) !== JSON.stringify(mergedCaps)) {
          changes.push({
            path: 'worka-source.json',
            content: JSON.stringify({ ...existingReceipt, capabilities: mergedCaps }, null, 2) + '\n',
          });
        }
      }
    }
    signal?.throwIfAborted();
    let version: string | undefined;
    try {
      version = await saveDraftFiles(note.codePath, [...changes, ...assets, ...deleteFiles.map(path => ({ path }))], async () => sourceFingerprint(note.codePath!), signal);
    } catch (error) {
      if (error instanceof DraftSaveRecoveryError) { this.app.core.dependencies.source(`code:${noteId}`); this.onCodeChange(noteId); }
      throw error;
    }
    this.app.core.dependencies.source(`code:${noteId}`); this.onCodeChange(noteId);
    return { accepted: true, version };
  }
  buildProgress(noteId: string) { this.app.core.dependencies.read(JSON.stringify(['source', `code:${noteId}`])); return this.codeEdits.get(noteId)?.operation.progress(); }
  /** Replaced by the plugin with the Chrome-backed check; replay copies and tests keep this answer. */
  compactCheck: CompactChecker = async () => unchecked('此宿主未启用界面检查');
  /** Explicit user conversion: publish one new contract and its supplied data together. */
  async replace(noteId: string, replacement: import('./application/contracts').NoteStructureReplacement, signal?: AbortSignal): Promise<CodeMutationResult> {
    return this.withCodeEdit(noteId, 'host', () => this.replaceUncoordinated(noteId, replacement, this.operation(noteId).signal), signal);
  }
  private async replaceUncoordinated(noteId: string, replacement: import('./application/contracts').NoteStructureReplacement, signal?: AbortSignal): Promise<CodeMutationResult> {
    return this.authorWrites.run(noteId, async () => {
      const before = await this.app.note(noteId), note = before.value;
      const state = await this.app.core.readRecord<JsonValue>('states', note.stateRef);
      const config = await this.app.core.readRecord<JsonValue>('states', `${noteId}:config`);
      if (!state || state.revision !== replacement.stateRevision || (note.codeVersion ?? null) !== replacement.codeVersion)
        throw new Error('替换基线已变化，请重新读取代码和状态');
      if (!note.codePath || (await this.get(noteId)).sourceVersion !== replacement.sourceVersion)
        throw new Error('候选源码版本已变化');
      const candidate = await this.buildCandidate(noteId, note.codePath, signal, undefined, 'author');
      const verify = async () => {
        signal?.throwIfAborted();
        if ((await this.get(noteId)).sourceVersion !== replacement.sourceVersion
          || await sourceFingerprint(note.codePath!) !== candidate.authorVersion
          || await sourceFingerprint(candidate.directory,true) !== candidate.sourceVersion) throw new Error('候选源码或产物已变化');
        if ((await this.app.core.listRecords('notes',{index:{field:'stateRef',value:note.stateRef}})).length !== 1)
          throw new Error('共享状态不能单独替换结构');
      };
      await verify();
      this.operation(noteId).stage = '检查界面'; this.operation(noteId).stageStartedAt = Date.now(); this.operation(noteId).changed();
      const check = await this.compactCheck(noteId, candidate.version, signal).catch(error => { signal?.throwIfAborted(); return unchecked(`界面检查未完成：${error instanceof Error ? error.message : String(error)}`); });
      await verify();
      await writeAuthorCandidate({ candidate, check, previousVersion: note.codeVersion });
      const writes: RecordCommitWrite[] = [{table:'states',key:note.stateRef,value:replacement.state,expectedRevision:replacement.stateRevision}];
      if (replacement.config !== undefined) writes.push({table:'states',key:`${noteId}:config`,value:replacement.config,expectedRevision:config?.revision ?? null});
      const { result } = await this.activateRuntime({noteId,version:candidate.version,directory:candidate.directory,outputDirectory:candidate.outputDirectory,
        viewEntry:candidate.viewEntry,actionsEntry:candidate.actionsEntry,capabilityAbi:candidate.capabilityAbi,signal,beforePersist:verify,
        dataCommit:{writes,options:{checks:[{table:'notes',key:noteId,expectedRevision:before.revision},
          {table:'states',key:note.stateRef,expectedRevision:replacement.stateRevision},
          {table:'states',key:`${noteId}:config`,expectedRevision:config?.revision ?? null}],scopes:[{table:'notes',prefix:''}],verify}},
        isCommitted:async()=>(await this.app.core.getNote(noteId))?.value.codeVersion === candidate.version});
      if (!result.ok) throw new Error(result.error);
      await this.pruneBuilds(resolve(this.app.dataRoot, 'builds', noteId), candidate.directory, typeof note.activeDirectory === 'string' ? note.activeDirectory : undefined);
      this.app.core.dependencies.source(`code:${noteId}`); this.onCodeChange(noteId);
      return {...await this.confirmedActivation(noteId, candidate.version),candidateVersion:candidate.version,check,design:check.design};
    });
  }
  activate(noteId: string, signal?: AbortSignal, sourceVersion?: string, retire?: CapabilityRetirement): Promise<CodeMutationResult> { return this.activateWith(noteId, signal, undefined, sourceVersion, retire); }
  /** Build and inspect a saved author tree without touching its active publication. */
  async prepareCandidate(noteId: string, sourceVersion: string, signal?: AbortSignal): Promise<CodeMutationResult> {
    return this.withCodeEdit(noteId, 'host', () => this.prepareCandidateUncoordinated(noteId, sourceVersion, this.operation(noteId).signal), signal);
  }
  private async prepareCandidateUncoordinated(noteId: string, sourceVersion: string, signal?: AbortSignal): Promise<CodeMutationResult> {
    const note = (await this.app.note(noteId)).value;
    if (!note.codePath || await sourceFingerprint(note.codePath) !== sourceVersion) throw new Error('保存后源码已变化，请重新读取');
    const candidate = await this.buildCandidate(noteId, note.codePath, signal, undefined, 'author');
    if (candidate.authorVersion !== sourceVersion) throw new Error('构建期间源码已变化，请重新保存');
    if (this.closing) throw new Error('便笺运行器正在关闭');
    this.operation(noteId).stage = '检查界面'; this.operation(noteId).stageStartedAt = Date.now(); this.operation(noteId).changed();
    const check = await this.compactCheck(noteId, candidate.version, signal).catch(error => { signal?.throwIfAborted(); return unchecked(`界面检查未完成：${error instanceof Error ? error.message : String(error)}`); });
    return this.authorWrites.run(noteId, async () => {
      signal?.throwIfAborted();
      if (this.closing) throw new Error('便笺运行器正在关闭');
      const current = await this.app.note(noteId);
      if (current.value.archived || current.value.codePath !== note.codePath || current.value.stateRef !== note.stateRef
        || await sourceFingerprint(note.codePath!) !== sourceVersion) throw new Error('预览期间便笺或源码已变化，请重新保存');
      await writeAuthorCandidate({ candidate, check });
      signal?.throwIfAborted();
      await this.app.core.updateNote(noteId, { candidateVersion: candidate.version, candidatePreview: Boolean(check.scenarios ? check.scenarios.live.screenshots?.compact : check.screenshots?.compact) }, { expectedRevision: current.revision });
      const activeDirectory = typeof current.value.activeDirectory === 'string' ? current.value.activeDirectory : undefined;
      const activeReceipt = activeDirectory ? await readAuthorCandidate(activeDirectory) : undefined;
      await this.pruneBuilds(resolve(this.app.dataRoot, 'builds', noteId), activeDirectory ?? candidate.directory,
        activeReceipt?.previousVersion ? candidateDirectory(this.app.dataRoot, noteId, activeReceipt.previousVersion) : undefined, candidate.directory);
      this.app.core.dependencies.source(`code:${noteId}`); this.onCodeChange(noteId);
      return { accepted: true, version: candidate.version, candidateVersion: candidate.version, sourceVersion, check: withoutActivationEvidence(check), design: check.design };
    });
  }

  /** The published version is the public contract; runtime identity is checked privately. */
  private async confirmedActivation(noteId: string, version: string): Promise<CodeMutationResult> {
    const published = (await this.app.core.getNote(noteId))?.value;
    const running = this.engine.getActive(noteId);
    if (published?.codeVersion !== version || running?.version !== version || running.directory !== published.activeDirectory)
      throw new Error(`激活未确认：期望 ${version}，已发布 ${published?.codeVersion ?? '未发布'}，当前运行 ${running?.version ?? '未加载'}；请核对原候选，勿重复切换`);
    return { accepted: true, version, actions: this.engine.getActions(noteId) };
  }

  /** Promote exactly the inspected build; never rebuild or silently promote another source version. */
  async activateChecked(noteId: string, signal?: AbortSignal, version?: string, retire?: CapabilityRetirement): Promise<CodeMutationResult> {
    return this.withCodeEdit(noteId, 'host', () => this.activateCheckedUncoordinated(noteId, this.operation(noteId).signal, version, retire), signal);
  }
  private async activateCheckedUncoordinated(noteId: string, signal?: AbortSignal, version?: string, retire?: CapabilityRetirement): Promise<CodeMutationResult> {
    if (!version) throw new Error('code.activate 需要 code.save 返回的候选 version');
    return this.authorWrites.run(noteId, async () => {
      signal?.throwIfAborted();
      if (this.closing) throw new Error('便笺运行器正在关闭');
      // A lost tool reply is not permission to switch the worker twice.
      // Reconcile the published pointer with the live runtime before touching a candidate.
      const published = (await this.app.note(noteId)).value;
      if (published.codeVersion === version) return this.confirmedActivation(noteId, version);
      if (this.engine.getActive(noteId)?.version === version)
        throw new Error(`候选 ${version} 已在运行，但发布记录为 ${published.codeVersion ?? '未发布'}；请先核对版本，不要重复激活`);
      const directory = candidateDirectory(this.app.dataRoot, noteId, version);
      const saved = await readAuthorCandidate(directory);
      if (!saved || saved.candidate.version !== version) throw new Error('候选版本不存在，请先 code.save');
      const { candidate, check } = saved;
      const note = (await this.app.note(noteId)).value;
      if (!note.codePath || await sourceFingerprint(note.codePath) !== candidate.authorVersion
        || await sourceFingerprint(directory, true) !== candidate.sourceVersion) throw new Error('候选源码或构建产物已变化，请重新保存');
      if (retire && (!note.codeVersion || retire.codeVersion !== note.codeVersion)) throw new Error('退役所依据的运行版本已变化，请重新核对');
      await writeAuthorCandidate({ candidate, check, previousVersion: note.codeVersion });
      let result: CodeMutationResult;
      if (note.codeVersion) result = await this.commitValidated(noteId, candidate, note.codePath, candidate.authorVersion!, signal, candidate.authorVersion, undefined, undefined, { keepAuthor: true, retire });
      else {
        if (retire) throw new Error('能力退役需要已发布的模型更新契约');
        result = await this.activateInitialCandidate(noteId, candidate, this.operation(noteId));
      }
      // Both fresh and existing notes pass through the same confirmed activation boundary.
      const performance = await noteStateProfile(this.app.core, noteId).catch(() => undefined);
      return { ...result, check, design: check?.design, ...(performance ? { performance } : {}) };
    });
  }
  activatePublished(noteId: string, signal?: AbortSignal, options?: { allowMissingCapabilities?: boolean }) { return this.activateWith(noteId, signal, '@published', undefined, undefined, options?.allowMissingCapabilities); }
  activateOfficial(noteId: string, templateKey: string, signal?: AbortSignal) { return this.activateWith(noteId, signal, templateKey); }
  afterImport(noteId: string, signal?: AbortSignal) { return this.engine.afterImport(noteId, signal); }
  private async activateWith(noteId: string, signal?: AbortSignal, templateKey?: string, sourceVersion?: string, retire?: CapabilityRetirement, allowMissingCapabilities?: boolean) {
    return this.withCodeEdit(noteId, 'host', () => this.activateWithUncoordinated(noteId, this.operation(noteId).signal, templateKey, sourceVersion, retire, allowMissingCapabilities), signal);
  }
  private async activateWithUncoordinated(noteId: string, signal?: AbortSignal, templateKey?: string, sourceVersion?: string, retire?: CapabilityRetirement, allowMissingCapabilities?: boolean) {
    if (this.closing) throw new Error('便笺运行器正在关闭');
    if (retire && (!sourceVersion || templateKey)) throw new Error('能力退役需要 sourceVersion，并使用候选激活');
    signal?.throwIfAborted();
    const operation = this.operation(noteId);
    this.buildErrors.delete(noteId);
    try {
      const result = await (templateKey ? this.loadOfficial(noteId, templateKey, operation, allowMissingCapabilities) : this.buildAndActivate(noteId, operation, sourceVersion, retire));
      this.setupResumeErrors.delete(noteId);
      return result;
    } catch (error) {
      this.buildErrors.set(noteId, error instanceof Error ? error.message : String(error));
      await this.writeDiagnostic(noteId, '界面更新未完成', error);
      throw error;
    }
  }
  async cancel(noteId: string) {
    return { accepted: true, cancelled: await this.codeEdits.cancel(noteId) };
  }
  private async activateInitialCandidate(noteId: string, candidate: CandidateBuild, operation: BuildOperation, officialProvenance?: NoteActivationRequest['officialProvenance'], allowMissingCapabilities?: boolean, installedSource?: NoteActivationRequest['installedSource']) {
    const { result: activated, missingCapabilities } = await this.activateRuntime({ ...candidate, noteId, officialProvenance, installedSource,
      signal: operation.signal, isCommitted: () => this.ownsPublishedBuild(noteId, candidate.version, candidate.directory) }, { allowMissingCapabilities });
    if (!activated.ok) throw new Error(activated.error);
    const confirmed = await this.confirmedActivation(noteId, candidate.version);
    return missingCapabilities.length ? { ...confirmed, missingCapabilities } : confirmed;
  }
  private async loadOfficial(noteId: string, templateKey: string, operation: BuildOperation, allowMissingCapabilities?: boolean) {
    if (templateKey !== '@published' && !/^[\w-]+$/.test(templateKey)) throw new Error('无效官方模板');
    const note = (await this.app.note(noteId)).value;
    if (!note.codePath) throw new Error('便笺没有作者目录');
    const published = templateKey === '@published';
    const artifactRoot = published ? resolve(note.codePath, PREBUILT) : resolve(this.packageRoot, 'dist/official', templateKey);
    if (!published && !await exists(resolve(artifactRoot, 'artifact.json'))) throw new Error('官方桌面构建产物缺失，请重新构建或安装完整的 Worka 发布包');
    const artifact = published ? await readPublishedArtifact(note.codePath) : JSON.parse(await readFile(resolve(artifactRoot, 'artifact.json'), 'utf8')) as OfficialArtifact;
    if (artifact.capabilityAbi !== NOTE_CAPABILITY_ABI)
      throw new Error('官方便笺能力协议已变化，请安装重新构建的 Worka 发布包');
    if (!published && artifact.sourceHash !== await officialSourceHash(note.codePath)) throw new Error('官方模板与构建产物不匹配，请重新构建 Worka');
    const initialOrigin: NoteActivationRequest['installedSource'] = !published
      ? { schemaVersion: 2, kind: 'official-note', template: templateKey, commit: artifact.sourceHash, sourceHash: artifact.sourceHash }
      : await (async () => {
        const sidecar = await readInstalledNoteSource(note.codePath!).catch(() => undefined);
        return sidecar ? { ...sidecar, sourceHash: artifact.sourceHash } : undefined;
      })();
    if (!published) {
      await cacheOfficialSource(this.app.dataRoot, note.codePath, artifact.sourceHash);
      await recordInstalledNoteSource(note.codePath, initialOrigin!);
    }
    const version = `${artifact.sourceHash.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
    const directory = resolve(this.app.dataRoot, 'builds', noteId, version);
    const outputDirectory = resolve(directory, 'output');
    operation.stage = '加载官方便笺'; operation.stageStartedAt = Date.now();
    let active = false;
    try {
      operation.signal.throwIfAborted();
      const built = await this.buildStaged(note.codePath, noteId, version, dirname(directory), directory, outputDirectory, operation);
      const candidate = built.candidate!;
      const result = await this.authorWrites.run(noteId, () => this.activateInitialCandidate(noteId, candidate, operation,
        !published ? { template: { key: templateKey, hash: artifact.sourceHash }, ...((artifact as OfficialArtifact).source ? { source: (artifact as OfficialArtifact).source } : {}) } : undefined,
        published && allowMissingCapabilities,
        initialOrigin));
      active = true;
      return result;
    } catch (error) {
      if (!active) await this.discardUnpublishedBuild(noteId, version, directory);
      throw error;
    }
  }
  /**
   * Ordinary edits use the same validated switch as updates once a note has a
   * published model contract: the candidate is checked against copies of its
   * data first, so a broken edit never becomes active.
   */
  private async buildAndActivate(noteId: string, operation: BuildOperation, sourceVersion?: string, retire?: CapabilityRetirement) {
    const note = (await this.app.note(noteId)).value;
    if (retire && note.codeVersion !== retire.codeVersion) throw new Error('退役所依据的运行版本已变化，请重新核对');
    if (!note.codeVersion) {
      if (retire) throw new Error('能力退役需要已发布的模型更新契约');
    }
    if (note.codeVersion) await this.validationBaseline(note);
    await this.authorWrites.peek(noteId);
    if (!note.codePath) throw new Error('便笺没有作者目录');
    const fingerprint = await sourceFingerprint(note.codePath);
    if (sourceVersion && fingerprint !== sourceVersion) throw new Error('激活前源码已变化，请重新核对');
    await assertNoteDirectoryPortability(note.codePath);
    const version = `${fingerprint.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
    const buildRoot = resolve(this.app.dataRoot, 'builds', noteId), directory = resolve(buildRoot, version);
    const previousDirectory = typeof note.activeDirectory === 'string' ? note.activeDirectory : undefined;
    let published = false;
    try {
      let result: CodeMutationResult | undefined;
      const built = await this.buildStaged(note.codePath, noteId, version, buildRoot, directory, resolve(directory, 'output'), operation, fingerprint, async ready => {
        const candidate = { ...ready, authorVersion: fingerprint };
        operation.stage = '验证并启动'; operation.stageStartedAt = Date.now();
        result = await this.authorWrites.run(noteId, async () => {
          if (note.codeVersion) return this.commitValidated(noteId, candidate, note.codePath!, fingerprint, operation.signal, fingerprint, undefined, undefined, { keepAuthor: true, retire });
          if (await sourceFingerprint(note.codePath!) !== fingerprint) throw Error('激活前源码已变化，请重新核对');
          return this.activateInitialCandidate(noteId, candidate, operation);
        });
        published = true;
        operation.stage = '收集类型诊断'; operation.stageStartedAt = Date.now();
        this.onCodeChange(noteId);
      }, 'author', previousDirectory);
      const message = await this.resolveBuildDiagnostics(noteId);
      await this.pruneBuilds(buildRoot, directory, previousDirectory);
      return { ...result!, ...(built.typeErrors ? { typeErrors: built.typeErrors } : {}), ...(message ? { message } : {}) };
    } catch (error) {
      if (!published) await this.discardUnpublishedBuild(noteId, version, directory);
      throw error;
    }
  }
  private async resolveBuildDiagnostics(noteId: string): Promise<string | undefined> {
    try {
      const diagnostic = await this.app.core.getNotification(`code:${noteId}`);
      if (diagnostic) await this.app.core.clearNotification(diagnostic.key, { occurrenceId: diagnostic.value.occurrenceId });
      await this.app.narrator.resolveInternal({ noteId }, '构建成功，问题已解决');
    } catch (error) {
      const message = `便笺已激活，但构建诊断清理失败：${error instanceof Error ? error.message : String(error)}`;
      this.app.native.logger.error(message);
      return message;
    }
  }
  /** The author tree a build was made from; rollback restores it with the code. */
  private async saveAuthorSnapshot(source: string, directory: string, expected?: string) {
    const target = resolve(directory, AUTHOR_SNAPSHOT);
    await rm(target, { recursive: true, force: true });
    const hash = await snapshotSource(source, target);
    if (expected && hash !== expected) throw new Error('激活前源码已变化，请重新核对');
  }
  /** Retained builds that can be restored, newest first. */
  async versions(noteId: string): Promise<NonNullable<CodeState['versions']>> {
    const note = (await this.app.note(noteId)).value;
    const buildRoot = resolve(this.app.dataRoot, 'builds', noteId);
    const rows: NonNullable<CodeState['versions']> = [];
    for (const entry of await readdir(buildRoot).catch(() => [] as string[])) {
      if (entry === 'package-cache') continue;
      const directory = resolve(buildRoot, entry);
      if (!await exists(resolve(directory, AUTHOR_SNAPSHOT)) || !await exists(resolve(directory, 'output'))) continue;
      const { mtimeMs } = await stat(directory);
      const saved = await readAuthorCandidate(directory);
      rows.push({ version: entry, active: note.codeVersion === entry, builtAt: Math.round(mtimeMs), ...(saved ? { candidate: true, check: saved.check } : {}) });
    }
    return rows.sort((a, b) => b.builtAt - a.builtAt);
  }
  /**
   * Switch back to a retained build and its author source through the same
   * validated pipeline. Current data and its version are checked against the
   * retained contract; an incompatible rollback is refused and the current version stays.
   */
  rollback(noteId: string, version: string, signal?: AbortSignal): Promise<CodeMutationResult> {
    return this.withCodeEdit(noteId, 'host', () => this.rollbackUncoordinated(noteId, version, this.operation(noteId).signal), signal);
  }
  private async rollbackUncoordinated(noteId: string, version: string, signal?: AbortSignal): Promise<CodeMutationResult> {
    if (this.closing) throw new Error('便笺运行器正在关闭');
    if (!/^[\w.-]+$/.test(version) || ['.', '..', 'package-cache'].includes(version)) throw new Error('无效的便笺版本');
    const operation = this.operation(noteId);
    signal?.throwIfAborted();
    const note = (await this.app.note(noteId)).value;
    if (note.codeVersion === version) return this.confirmedActivation(noteId, version);
    if (!note.codePath) throw new Error('便笺没有作者目录');
    const directory = resolve(this.app.dataRoot, 'builds', noteId, version), author = resolve(directory, AUTHOR_SNAPSHOT), output = resolve(directory, 'output');
    if (!await exists(author) || !await exists(output)) throw new Error('该版本没有保留可恢复的构建和源码');
    const saved = await readAuthorCandidate(directory);
    if (saved && await sourceFingerprint(directory, true) !== saved.candidate.sourceVersion) throw new Error('候选构建产物已变化，不能回退');
    operation.stage = '验证旧版本'; operation.stageStartedAt = Date.now();
    const viewEntry = resolve(output, 'index.html'), actionsEntry = resolve(output, 'actions.mjs');
    const candidate: CandidateBuild = { directory, version, outputDirectory: output, sourceVersion: await sourceFingerprint(directory, true),
      authorVersion: await sourceFingerprint(author),
      ...(await exists(viewEntry) ? { viewEntry } : {}), ...(await exists(actionsEntry) ? { actionsEntry } : {}) };
    const base = await sourceFingerprint(note.codePath);
    const result = await this.authorWrites.run(noteId, () => this.commitValidated(noteId, candidate, author, base, operation.signal, base));
    await this.resolveBuildDiagnostics(noteId);
    return { ...result, ...(saved ? { check: saved.check, design: saved.check?.design } : {}) };
  }
  /** Current publication metadata is the baseline for candidate data validation. */
  private async validationBaseline(note: import('./core/types').NoteRecord) {
    const activeRelations = (await this.app.skillConnections?.list().catch(() => []) ?? [])
      .filter(relation => !relation.archived && relation.nodeIds.includes(note.id));
    const connections = activeRelations.map(relation => {
      const sub = relation.subscriptions.find(item => item.noteId === note.id);
      const events = [...new Set([...(sub?.events ?? []), ...(sub?.boundEvents ?? [])])];
      return { name: relation.name, events };
    });
    const requiredEvents = [...new Set(connections.flatMap(conn => conn.events))];
    const hasWorker = typeof note.actionsEntry === 'string' && !!note.actionsEntry;
    const storedContract = note.capabilityContract;
    if (!hasWorker && !storedContract) {
      if (await this.app.core.readRecord('note_db', `${note.id}/$documents/model`))
        throw new Error('当前发布缺少数据版本，无法验证更新');
      return { previousDataVersion: undefined, requiredActions: [], requiredQueries: [], requiredEvents, connections, newModel: true };
    }
    const contract = outdatedPublicationBaseline(note) ?? activeExecutableContract(note);
    if (note.codeVersion && !contract?.update?.dataVersion) throw new Error('当前发布缺少数据版本，无法验证更新');
    return {
      previousDataVersion: contract?.update?.dataVersion,
      requiredActions: contract?.actions.map(action => action.name) ?? [],
      requiredQueries: contract?.queries.map(query => query.name) ?? [],
      requiredEvents,
      connections,
      newModel: false,
    };
  }
  /** Synthetic preview has its own database and worker, never the installed note's data. */
  async openPreview(noteId: string, version: string, mode: 'fixture' | 'empty' = 'fixture', signal?: AbortSignal): Promise<import('./runtime/preview-fixture').PreviewSession | undefined> {
    signal?.throwIfAborted();
    if (!/^[\w.-]+$/.test(version) || ['.', '..', 'package-cache'].includes(version)) throw new Error('无效的便笺版本');
    const note = (await this.app.note(noteId)).value;
    const directory = resolve(this.app.dataRoot, 'builds', noteId, version);
    const { readPreviewFixture } = await import('./runtime/preview-fixture');
    // First publication has no active query runtime. Evaluate its empty state
    // with the candidate itself, without loading author-supplied sample rows.
    const fixture: import('./runtime/preview-fixture').PreviewSession['fixture'] | undefined = mode === 'empty' ? { documents: [], source: 'empty-candidate', revision: version } : await readPreviewFixture(directory);
    if (!fixture) return undefined;
    const outputDirectory = resolve(directory, 'output');
    const actionsEntry = resolve(outputDirectory, 'actions.mjs');
    const proof = await validateCandidate({ host: this.host,
      worker: { command: process.execPath, workerEntry: resolve(this.packageRoot, 'dist/worker.js') },
      noteId, stateRef: note.stateRef,
      state: { value: {}, revision: 'preview', updatedAt: new Date(0).toISOString() },
      ...(fixture.config ? { config: { value: fixture.config, revision: 'preview', updatedAt: new Date(0).toISOString() } } : {}),
      candidate: { directory, outputDirectory, version, sourceVersion: version, ...(await exists(actionsEntry) ? { actionsEntry } : {}) },
      signal, initializeDefaults: true, previewConfig: fixture.config, publicationFixture: fixture.documents, requiredActions: [], requiredQueries: [], retainProcess: true,
      spawnWorker: spec => spawnValidationWorker(this.app, spec, directory),
    });
    return { fixture, read: proof.read,
      query: (name, input) => { if (!proof.process) return Promise.reject(new Error('预览没有查询入口')); return proof.process.query(name, input, { kind: 'user' }); },
      dispose: () => proof.dispose() };
  }
  /** Build and validate a candidate on copies of current data without switching anything. */
  async checkCandidate(noteId: string, candidate: CandidateBuild, signal?: AbortSignal): Promise<{ checks: string[] }> {
    return this.withCodeEdit(noteId, 'host', () => this.authorWrites.run(noteId, async () => {
      const ownedSignal = this.operation(noteId).signal;
      ownedSignal.throwIfAborted();
      const note = (await this.app.note(noteId)).value;
      const state = await this.app.core.readRecord<JsonValue>('states', note.stateRef);
      if (!state) throw new Error('便笺状态缺失');
      const config = await this.app.core.readRecord<JsonValue>('states', `${noteId}:config`);
      try {
        await this.app.providerDependencies?.acquire(noteId, candidate.version, candidate.directory, candidate.outputDirectory, ownedSignal, { requirePlan: true });
        const proof = await validateCandidate({ host: this.host, worker: { command: process.execPath, workerEntry: resolve(this.packageRoot, 'dist/worker.js') },
          noteId, stateRef: note.stateRef, state: { value: state.value, revision: state.revision, updatedAt: new Date(state.updatedAt).toISOString() },
          ...(config ? { config: { value: config.value, revision: config.revision, updatedAt: new Date(config.updatedAt).toISOString() } } : {}),
          candidate, ...await this.validationBaseline(note),
          signal: ownedSignal, spawnWorker: spec => spawnValidationWorker(this.app, spec, candidate.directory), onDiagnostic: error => this.app.native.logger.error(error.message) });
        await proof.dispose();
        return { checks: proof.checks };
      } finally { await this.settleProviders(noteId); }
    }), signal);
  }
  private async ownsPublishedBuild(noteId: string, version: string, directory: string): Promise<boolean> {
    const note = (await this.app.core.getNote(noteId))?.value;
    return note?.codeVersion === version && note.activeDirectory === directory;
  }
  private async discardUnpublishedBuild(noteId: string, version: string, directory: string): Promise<void> {
    try {
      if (!await this.ownsPublishedBuild(noteId, version, directory) && !(await pinnedBuilds(this.app.dataRoot)).has(directory)) await rm(directory, { recursive: true, force: true });
    } catch (error) {
      // If ownership cannot be established, keep the directory for recovery.
      this.app.native.logger.error(`清理失败的构建目录失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  private async sealBuild(directory: string) {
    // Sealing is an optimization, not a prerequisite for activation. A linked
    // or incomplete build stays fully copied by App maintenance.
    await sealNoteBuild(directory).catch(error => this.app.native.logger.error(`封存构建失败，将继续使用完整备份：${String(error)}`));
  }
  private async buildStaged(codePath: string, noteId: string, version: string, buildRoot: string, directory: string, outputDirectory: string, operation: BuildOperation, expectedSourceHash?: string, onReady?: (candidate: CandidateBuild) => Promise<void>, purpose: 'update' | 'author' | 'rebuild' = 'update', previousDirectory?: string): Promise<CodeMutationResult & { candidate?: CandidateBuild }> {
    operation.signal.throwIfAborted();
    const prebuilt = purpose === 'rebuild' ? undefined : await this.prebuiltCandidate(codePath, directory, version, purpose);
    if (this.app.replay) channel('worka.replay.note-build').publish({ noteId, version, prebuilt: Boolean(prebuilt) });
    if (prebuilt) {
      await this.saveAuthorSnapshot(codePath, directory, expectedSourceHash);
      operation.signal.throwIfAborted();
      await onReady?.(prebuilt);
      await this.sealBuild(directory);
      return { accepted: true, version, candidate: prebuilt };
    }
    await mkdir(directory, { recursive: true });
    // SDK files (or symlinks) in the author tree are generated dependencies,
    // not source: stage only the SDK shipped with this host version.
    const copiedSourceHash = await snapshotSource(codePath, directory);
    if (expectedSourceHash && copiedSourceHash !== expectedSourceHash) throw new Error('激活前源码已变化，请重新核对');
    await this.saveAuthorSnapshot(codePath, directory, copiedSourceHash);
    const authorInputs = await captureAuthorBuildInputs(directory);
    const packageFile = resolve(directory, 'package.json');
    let manifest = await exists(packageFile) ? JSON.parse(await readFile(packageFile, 'utf8')) : { name: `note-${noteId}`, private: true, type: 'module' };
    const updateConfig = await this.app.updates?.buildConfig(noteId);
    if (updateConfig?.registry) {
      const scopes = new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).filter(name => name.startsWith('@')).map(name => name.split('/')[0]));
      await writeFile(resolve(directory, '.npmrc'), [`registry=${updateConfig.registry}`, ...[...scopes].map(scope => `${scope}:registry=${updateConfig.registry}`)].join('\n') + '\n');
      for (const spec of Object.values({ ...manifest.dependencies, ...manifest.devDependencies })) {
        if (typeof spec === 'string' && /^(https?:|git|github:)/.test(spec)) throw new Error('更新依赖含直接远程地址，请先核对并改用配置的包源');
      }
    }
    const writableRoot = buildRoot;
    const buildTmp = await buildTemp(directory);
    const cache = resolve(this.app.dataRoot, 'deps/.download-cache');
    operation.signal.throwIfAborted();
    const registry = updateConfig?.registry || undefined;
    // Verification can deny network in the existing note-build sandbox without
    // nesting a second macOS sandbox or restricting the Electron UI.
    const noteNetwork = process.env.WORKA_TEST_NOTE_OFFLINE === '1' ? { network: 'deny' as const } : undefined;
    const commandRunner: import('./runtime/build').NoteBuildCommandRunner = { run: async command => {
      const env = { ...command.env, ...(registry ? { npm_config_registry: registry, BUN_CONFIG_REGISTRY: registry } : {}), BUN_INSTALL_CACHE_DIR: cache, TMPDIR: buildTmp };
      return operation.run('编译界面与后台', 120_000, async (signal, output) => {
        // Host-owned Windows compilers opt out explicitly; offline verification still requires confinement.
        const spawnOptions = command.confine === false && !noteNetwork ? { confine: false as const } : noteNetwork;
        const process = await this.app.native.spawn({ argv: [command.command, ...command.args], cwd: command.cwd, env, signal, graceMs: 3000, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } }, writableRoot, spawnOptions);
        const result = await collectNoteBuildOutput(process, current => { operation.changed(); output(current); });
        signal.throwIfAborted();
        return result;
      });
    } };
    const fileSystem = { exists, readFile: (path: string) => readFile(path, 'utf8'), writeFile: async (path: string, contents: string) => { await writeFile(path, contents); }, mkdir: async (path: string) => { await mkdir(path, { recursive: true }); } };
    // Optional declarations stay outside the executable fingerprint while the
    // validated activation checks its immutable bundle. Publish them afterwards.
    const contractStage = onReady ? resolve(directory, '.build/contract') : undefined;
    let readyCalled = false;
    const candidateFor = async (built: import('./runtime/build').NoteBuildResult): Promise<CandidateBuild> => ({
      directory, version, outputDirectory, sourceVersion: await sourceFingerprint(directory, true),
      ...(built.viewEntry ? { viewEntry: built.viewEntry } : {}), ...(built.actionsEntry ? { actionsEntry: built.actionsEntry } : {}),
    });
    const ready = async (built: import('./runtime/build').NoteBuildResult) => {
      await authorInputs.finish();
      operation.signal.throwIfAborted();
      await onReady?.(await candidateFor(built));
      readyCalled = true;
    };
    const builder = new BunNoteBuilder({ bunExecutable: this.bunPath, tailwindHelper: resolve(this.packageRoot, 'dist/tailwind-helper.mjs'), contractHelper: resolve(this.packageRoot, 'dist/build-note-contract.mjs'), installDependencies: false, fileSystem, commandRunner,
      contractOutputDirectory: contractStage, onBundlesReady: onReady ? ready : undefined,
      prepareDependencies: async () => {
        const published = previousDirectory ? undefined : (await this.app.note(noteId)).value;
        const prior = previousDirectory ?? (typeof published?.activeDirectory === 'string' ? published.activeDirectory : undefined);
        return prepareNoteDependencies({ directory, dataRoot: this.app.dataRoot, packageRoot: this.packageRoot, registry, previousDirectory: prior,
        onDiagnostic: error => this.app.native.logger.error(error.message),
        install: async (cwd, frozen, resolveOnly) => {
          await mkdir(cache, { recursive: true });
          const installRoot = resolve(this.app.dataRoot, 'deps');
          const installTmp = await buildTemp(installRoot);
          await this.runInstall({ command: this.bunPath, args: ['install', '--no-progress', '--save-text-lockfile', ...(resolveOnly ? ['--lockfile-only', '--ignore-scripts'] : []), ...(frozen ? ['--frozen-lockfile'] : []), '--cache-dir', cache], cwd },
            { TMPDIR: installTmp, ...(registry ? { npm_config_registry: registry, BUN_CONFIG_REGISTRY: registry } : {}) }, operation, installRoot, cache, registry);
        } });
      },

    });
    const built = await builder.build({ noteId, version, directory, outputDirectory });
    if (!readyCalled) await ready(built);
    if (contractStage && await exists(resolve(contractStage, 'manifest.json'))) {
      try { await rename(contractStage, resolve(outputDirectory, 'contract')); }
      catch (error) { this.app.native.logger.error(`发布便笺契约文档失败：${String(error)}`); }
    }
    await releaseNoteBuildDependencies(directory);
    await this.sealBuild(directory);
    // A late cancellation only stops advisory work; the published version stays live.
    if (!onReady) operation.signal.throwIfAborted();
    return { accepted: true, version, typeErrors: built.typeErrors, candidate: await candidateFor(built) };
  }

  /** Build immutable update code without replacing the author draft or live runtime. */
  private async prebuiltCandidate(source: string, directory: string, version: string, purpose: 'update' | 'author'): Promise<CandidateBuild | undefined> {
    if (await exists(resolve(source, 'worka-note.json')) && (await readNotePublication(source)).files.some(file => file.startsWith(PREBUILT))) {
      // Edited source must rebuild, but corrupt frozen bytes must never become a fallback.
      const artifact = await readPublishedArtifact(source, undefined, { allowSourceChanges: true });
      if (artifact.sourceHash !== await publicationHash(source)) return;
      await snapshotSource(source, directory);
      const outputDirectory = resolve(directory, 'output');
      await copyPublishedOutput(directory, outputDirectory, artifact);
      const manifest = resolve(outputDirectory, 'contract/manifest.json');
      if (await exists(manifest)) { const contract = JSON.parse(await readFile(manifest, 'utf8')); await writeFile(manifest, JSON.stringify({ ...contract, codeVersion: version }, null, 2)); }
      const entries = { ...(artifact.viewEntry ? { viewEntry: childPath(outputDirectory, artifact.viewEntry) } : {}),
        ...(artifact.actionsEntry ? { actionsEntry: childPath(outputDirectory, artifact.actionsEntry) } : {}) };
      return { directory, version, outputDirectory, sourceVersion: await sourceFingerprint(directory, true), capabilityAbi: artifact.capabilityAbi, ...entries };
    }
    const origin = await readInstalledNoteSource(source);
    if (origin?.kind !== 'official-note') return;
    const root = resolve(this.packageRoot, 'dist/official', origin.template);
    const artifact: OfficialArtifact = JSON.parse(await readFile(resolve(root, 'artifact.json'), 'utf8'));
    if (artifact.capabilityAbi !== NOTE_CAPABILITY_ABI || await officialSourceHash(resolve(root, 'source')) !== artifact.sourceHash)
      throw new Error('官方便笺更新制品与固定目标不一致');
    // An author edit of an older installed note compiles its own source. It
    // must never substitute the newer bundled artifact for the pinned one.
    if (artifact.sourceHash !== origin.commit) {
      if (purpose === 'author') return;
      throw new Error('官方便笺更新制品与固定目标不一致');
    }
    // Only provenance is rewritten by the updater. Every authored byte, including
    // extra files and binary resources, must still match the published template.
    if (await officialSourceHash(source) !== await officialSourceHash(resolve(root, 'source'))) return;
    await snapshotSource(source, directory);
    const outputDirectory = resolve(directory, 'output');
    await cp(resolve(root, 'output'), outputDirectory, { recursive: true });
    if (artifact.buildLock) {
      const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
      const lock = parseNoteBuildLock(JSON.stringify(artifact.buildLock));
      assertBusinessLockComplete(lock, manifest, MANAGED_DEPENDENCIES);
      await mkdir(resolve(directory, '.build'), { recursive: true });
      await writeFile(resolve(directory, '.build/bun.lock'), JSON.stringify(lock));
    }
    const manifest = resolve(outputDirectory, 'contract/manifest.json');
    if (await exists(manifest)) {
      const contract = JSON.parse(await readFile(manifest, 'utf8'));
      await writeFile(manifest, JSON.stringify({ ...contract, codeVersion: version }, null, 2));
    }
    const entries = { ...(artifact.viewEntry ? { viewEntry: childPath(outputDirectory, artifact.viewEntry) } : {}),
      ...(artifact.actionsEntry ? { actionsEntry: childPath(outputDirectory, artifact.actionsEntry) } : {}) };
    for (const path of Object.values(entries)) await access(path);
    return { directory, version, outputDirectory, sourceVersion: await sourceFingerprint(directory, true), ...entries };
  }
  async buildCandidate(noteId: string, sourceDirectory: string, signal?: AbortSignal, previous?: CandidateBuild, purpose: 'update' | 'author' = 'update', editor = 'host'): Promise<CandidateBuild> {
    return this.withCodeEdit(noteId, editor, () => this.buildCandidateUncoordinated(noteId, sourceDirectory, previous, purpose), signal);
  }
  private async buildCandidateUncoordinated(noteId: string, sourceDirectory: string, previous?: CandidateBuild, purpose: 'update' | 'author' = 'update'): Promise<CandidateBuild> {
    const operation = this.operation(noteId);
    const version = `${purpose === 'author' ? 'candidate' : 'update'}-${randomUUID()}`;
    const buildRoot = resolve(this.app.dataRoot, 'builds', noteId), directory = resolve(buildRoot, version);
    try {
      operation.signal.throwIfAborted();
      if (purpose === 'author') await assertNoteDirectoryPortability(sourceDirectory);
      const authorVersion = await sourceFingerprint(sourceDirectory);
      operation.signal.throwIfAborted();
      // Candidates belong to immutable source/output, not the process that built them.
      if (previous?.authorVersion === authorVersion
        && await exists(previous.directory) && await sourceFingerprint(previous.directory, true) === previous.sourceVersion) {
        operation.signal.throwIfAborted();
        return previous;
      }
      const built = await this.buildStaged(sourceDirectory, noteId, version, buildRoot, directory, resolve(directory, 'output'), operation, authorVersion, undefined, purpose, previous?.directory);
      if (await sourceFingerprint(sourceDirectory) !== authorVersion) throw new Error('构建期间候选源码已变化');
      operation.signal.throwIfAborted();
      return { ...built.candidate!, authorVersion };
    } catch (error) {
      // No candidate has escaped to the caller yet. Preserve it if publication
      // ownership is uncertain, just as for a failed ordinary activation.
      await this.discardUnpublishedBuild(noteId, version, directory);
      throw error;
    }
  }
  async commitCandidate(noteId: string, candidate: CandidateBuild, sourceDirectory: string, sourceVersion: string, signal?: AbortSignal, baseSourceHash?: string, authorize?: () => Promise<void>, publicationChecks?: import('./core/types').RecordCommitOptions['checks'], editor = 'host', installedSource?: import('./updates/publication-source').InstalledNoteSource): Promise<CodeMutationResult> {
    return this.withCodeEdit(noteId, editor, () => this.commitCandidateUncoordinated(noteId, candidate, sourceDirectory, sourceVersion, this.operation(noteId).signal, baseSourceHash, authorize, publicationChecks, installedSource), signal);
  }
  private async commitCandidateUncoordinated(noteId: string, candidate: CandidateBuild, sourceDirectory: string, sourceVersion: string, signal?: AbortSignal, baseSourceHash?: string, authorize?: () => Promise<void>, publicationChecks?: import('./core/types').RecordCommitOptions['checks'], installedSource?: import('./updates/publication-source').InstalledNoteSource): Promise<CodeMutationResult> {
    return this.authorWrites.run(noteId, async () => {
      signal?.throwIfAborted();
      return this.commitValidated(noteId, candidate, sourceDirectory, sourceVersion, signal, baseSourceHash, authorize, publicationChecks, { requireProviderPlan: true, ...(installedSource ? { installedSource } : {}) });
    });
  }
  /**
   * The one switch for note code: validate the built candidate against a copy of
   * current state, config and database (contract, declared checks,
   * a real worker), then publish code and data in one transaction. A failure
   * leaves the active version running. `keepAuthor` preserves the draft for
   * author edits and rebuilds of already-published source.
   */
  private async commitValidated(noteId: string, candidate: CandidateBuild, sourceDirectory: string, sourceVersion: string, signal?: AbortSignal, baseSourceHash?: string, authorize?: () => Promise<void>, publicationChecks?: import('./core/types').RecordCommitOptions['checks'], options: { keepAuthor?: boolean; retire?: CapabilityRetirement; requireProviderPlan?: boolean; installedSource?: import('./updates/publication-source').InstalledNoteSource } = {}): Promise<CodeMutationResult> {
    const noteSnapshot = await this.app.note(noteId), note = noteSnapshot.value;
    if (options.retire && note.codeVersion !== options.retire.codeVersion) throw new Error('退役所依据的运行版本已变化，请重新核对');
    // Both guards refer to the same complete author-tree fingerprint; do not reread every source file.
    if (!note.codePath || !baseSourceHash || sourceVersion !== baseSourceHash || await sourceFingerprint(note.codePath) !== baseSourceHash)
      throw new Error('更新期间草稿或资源已变化，重新适配后再激活');
    if (await sourceFingerprint(candidate.directory,true) !== candidate.sourceVersion || await sourceFingerprint(sourceDirectory) !== candidate.authorVersion)
      throw new Error('已构建候选发生变化，必须重新验证');
    if (!options.keepAuthor) await readNotePublication(sourceDirectory);
    const boundProject = note.desktopId ? await this.app.desktopSources?.get(note.desktopId) : null;
    // Export visibility is not source ownership: an unplaced draft can already
    // own author files in the project, while an unbound note stays unbound.
    const authoritative = boundProject ? await this.app.desktopSources!.noteAuthorDirectory(noteId) : null;
    const project = authoritative ? boundProject : null;
    if (authoritative && resolve(authoritative) !== resolve(note.codePath)) throw new Error('便笺作者目录与桌面源码绑定不一致');
    const projectRecord = project ? await this.app.core.readRecord('records', `${note.desktopId}:source-project`) : null;
    const projectManifest = project ? await readFile(resolve(project.directory, 'desktop.json'), 'utf8') : undefined;
    if (project && JSON.stringify(projectRecord?.value) !== JSON.stringify(project)) throw new Error('桌面源码绑定已变化');
    const baseline = await this.validationBaseline(note);
    const state = await this.app.core.readRecord<JsonValue>('states', note.stateRef);
    if (!state) throw new Error('便笺状态缺失');
    const config = await this.app.core.readRecord<JsonValue>('states', `${noteId}:config`);
    const oldSetup = this.engine.getActive(noteId)?.setupEnabled;
    this.validating.add(noteId);
    let proof: Awaited<ReturnType<typeof validateCandidate>> | undefined, adopted = false;
    try {
      if (oldSetup) await this.pause(noteId);
      else await this.engine.pauseSetup(noteId);
      await this.app.providerDependencies?.acquire(noteId, candidate.version, candidate.directory, candidate.outputDirectory, signal, { requirePlan: options.requireProviderPlan });
      proof = await validateCandidate({ host: this.host, worker: { command: process.execPath, workerEntry: resolve(this.packageRoot, 'dist/worker.js') },
        noteId, stateRef: note.stateRef, state: { value: state.value, revision: state.revision, updatedAt: new Date(state.updatedAt).toISOString() },
        ...(config ? { config: { value: config.value, revision: config.revision, updatedAt: new Date(config.updatedAt).toISOString() } } : {}),
        candidate, ...baseline,
        retire: options.retire,
        retainProcess:true, signal, spawnWorker:spec=>spawnValidationWorker(this.app,spec,candidate.directory), onDiagnostic: error => this.app.native.logger.error(error.message) });
      signal?.throwIfAborted();
      if ((await this.app.core.readRecord('states', note.stateRef))?.revision !== state.revision || (await this.app.core.readRecord('states', `${noteId}:config`))?.revision !== config?.revision)
        throw new Error('验证期间数据或配置已变化，重新验证最新数据');
      await proof.assertCurrent();
      if (await sourceFingerprint(note.codePath) !== baseSourceHash || await sourceFingerprint(sourceDirectory) !== candidate.authorVersion
        || await sourceFingerprint(candidate.directory,true) !== candidate.sourceVersion)
        throw new Error('验证期间草稿、候选源码或构建产物已变化');
      const authorDirectory = project || options.keepAuthor ? note.codePath : resolve(this.app.dataRoot,'updates/authors',noteId,candidate.version);
      if (!project && !options.keepAuthor) {
        await rm(authorDirectory,{recursive:true,force:true});
        await snapshotSource(sourceDirectory,authorDirectory);
      }
      const verify = async () => {
        const current = (await this.app.core.getNote(noteId))?.value;
        // Bind validation to its publication and data ownership. The commit merges
        // current presentation and background intent under the existing note CAS.
        if (!current || current.codePath !== note.codePath || current.desktopId !== note.desktopId
          || !await this.publicationIsCurrent(note)())
          throw new Error('验证期间便笺绑定或发布契约已变化，重新验证最新状态');
        if ((await this.app.core.readRecord('states',note.stateRef))?.revision !== state.revision
          || (await this.app.core.readRecord('states',`${noteId}:config`))?.revision !== config?.revision)
          throw new Error('切换前数据或配置已变化，保留最新写入并重新验证');
        if (await sourceFingerprint(note.codePath!) !== (project && !options.keepAuthor ? candidate.authorVersion : baseSourceHash)) throw new Error('切换前草稿资源已变化');
        if (project && (JSON.stringify(await this.app.desktopSources!.get(note.desktopId!)) !== JSON.stringify(project)
          || await readFile(resolve(project.directory, 'desktop.json'), 'utf8') !== projectManifest))
          throw new Error('切换前桌面源码绑定已变化');
        if (await sourceFingerprint(sourceDirectory) !== candidate.authorVersion || (!options.keepAuthor && await sourceFingerprint(authorDirectory) !== candidate.authorVersion)
          || await sourceFingerprint(candidate.directory,true) !== candidate.sourceVersion) throw new Error('切换前候选源码或构建产物已变化');
        await proof!.assertCurrent();
      };
      const writes: RecordCommitWrite[] = [];
      signal?.throwIfAborted();
      const activate = async () => {
        const { result: activated } = await this.activateRuntime({ noteId, version: candidate.version, directory: candidate.directory, outputDirectory: candidate.outputDirectory,
          viewEntry: candidate.viewEntry, actionsEntry: candidate.actionsEntry, capabilityAbi: candidate.capabilityAbi, authorDirectory,
          ...(options.installedSource ? { installedSource: options.installedSource } : {}),
          signal, beforePersist: async () => {
            await authorize?.();
            await verify();
          },
          dataCommit:{writes,documents:proof!.documents,options:{checks:[{table:'states',key:note.stateRef,expectedRevision:state.revision},{table:'states',key:`${noteId}:config`,expectedRevision:config?.revision ?? null}, ...(publicationChecks ?? []), ...(projectRecord ? [{ table: 'records', key: projectRecord.key, expectedRevision: projectRecord.revision }] : [])],
            verify:async()=>{signal?.throwIfAborted();await verify();await authorize?.();signal?.throwIfAborted();}}},
          isCommitted:async()=>(await this.app.core.getNote(noteId))?.value.codeVersion === candidate.version,
          ...(proof!.process ? { prepared:{process:proof!.process,prepareLive:proof!.prepareLive,promote:proof!.promote} } : {}) });
        adopted = (await this.app.core.getNote(noteId))?.value.codeVersion === candidate.version;
        if (!activated.ok && !adopted) throw new Error(activated.error);
      };
      if (project && !options.keepAuthor) await commitAuthorSource({ directory: authorDirectory, candidate: sourceDirectory, baseHash: baseSourceHash,
        candidateHash: candidate.authorVersion, signal }, activate);
      else await activate();
      // For project updates, check *after* commitAuthorSource returns so an uncertain
      // post-commit runtime receipt never rolls back author files behind the published code.
      try { return await this.confirmedActivation(noteId, candidate.version); }
      finally { this.app.core.dependencies.source(`code:${noteId}`); this.onCodeChange(noteId); }
    } finally {
      try {
        await this.settleProviders(noteId);
        if (!adopted) {
          await proof?.dispose();
          if (oldSetup) {
            try { await this.resume(noteId); }
            catch (error) { this.app.native.logger.warn(`便笺后台恢复失败：${String(error)}`); }
          }
        }
      } finally {
        this.validating.delete(noteId);
        const pending = this.pendingProviderResumes.get(noteId);
        this.pendingProviderResumes.delete(noteId);
        if (!this.closing) for (const name of pending ?? []) {
          try { await this.resumeExtension(name); }
          catch (error) { this.app.native.logger.error(`插件后台恢复失败：${String(error)}`); }
        }
      }
    }
  }
  /** The plugin's own React/shared UI dependencies, laid out once as a Bun cache every note clones. */
  private async runInstall(command: NoteBuildCommand, env: Record<string, string | undefined>, operation: BuildOperation, buildRoot: string, cache: string, registry?: string) {
    return operation.run('安装依赖', 300_000, async (deadline, output) => {
      let stdout = '', stderr = '', received = 0;
      const log = () => [stdout, stderr].filter(Boolean).join('\n');
      output(log);
      const sizes = new Map<string, number>();
      return watchedInstall({ signal: deadline, registry, env: { ...process.env, ...env }, log,
        activity: async () => ({ output: received, ...await measureInstall(cache, resolve(command.cwd, 'node_modules'), sizes) }),
        run: async ({ signal }) => {
          const child = await this.app.native.spawn({ argv: [command.command, ...command.args], cwd: command.cwd, env, signal, graceMs: 3000, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } }, buildRoot, process.env.WORKA_TEST_NOTE_OFFLINE === '1' ? { network: 'deny' } : undefined);
          const append = (stream: 'out' | 'err') => (chunk: Buffer | string) => {
            const text = chunk.toString(); received += text.length;
            if (stream === 'out') stdout = (stdout + text).slice(-65536); else stderr = (stderr + text).slice(-65536);
            operation.changed();
          };
          child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8');
          child.stdout?.on('data', append('out')); child.stderr?.on('data', append('err'));
          const result = await child.done;
          signal.throwIfAborted();
          return { exitCode: result.exitCode ?? 1, stdout, stderr };
        } });
    });
  }
  /** Keep the active build, its predecessor and the newest others (rollback targets, RETAINED_BUILDS in all). */
  private async pruneBuilds(buildRoot: string, activeDirectory: string, previousDirectory?: string, latestCandidate?: string): Promise<void> {
    const keep = new Set([activeDirectory, ...(previousDirectory !== undefined && dirname(previousDirectory) === buildRoot ? [previousDirectory] : []), ...(latestCandidate ? [latestCandidate] : [])]);
    const pins = await pinnedBuilds(this.app.dataRoot).catch(error => {
      this.app.native.logger.error(`读取更新备份引用失败，保留历史构建：${String(error)}`); return undefined;
    });
    if (!pins) return;
    const candidates: Array<{ path: string; at: number }> = [];
    for (const entry of await readdir(buildRoot).catch(() => [] as string[])) {
      // The note-scoped Bun package cache is shared across versions.
      // Updates may still own, validate or recover these directories. Their
      // retirement needs publication-wide ownership, not this ordinary prune.
      if (entry === 'package-cache' || entry.startsWith('update-')) continue;
      const path = resolve(buildRoot, entry);
      if (keep.has(path) || pins.has(path)) continue;
      candidates.push({ path, at: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0 });
    }
    candidates.sort((a, b) => b.at - a.at);
    for (const { path } of candidates.slice(Math.max(0, RETAINED_BUILDS - keep.size))) {
      // A prune failure never changes the activation result.
      await rm(path, { recursive: true, force: true }).catch((error: unknown) => {
        this.app.native.logger.error(`清理历史构建目录失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
  async executeCommand(noteId: string, name: string, input: import('./core/types').JsonValue | undefined, context: import('./resources/commands').CommandContext): Promise<JsonValue> {
    const owner = (await this.app.note(noteId)).value;
    let caller = context.caller ?? {kind:'user' as const};
    if (owner.archived && caller.kind !== 'user' && caller.kind !== 'agent' || !await this.app.core.desktopRunnable(owner.desktopId)) throw new Error('便笺或桌面不可运行');
    if (!owner.archived && !owner.followingPaused && this.setupResumeErrors.has(noteId)) {
      await this.resume(noteId).catch(() => {});
    }
    const { resolveRequestCause } = await import('./dispatch/object-call');
    const { withRequestCaller, currentRequestCaller } = await import('./core/request-origin');
    const resolved = caller.sessionId ? await resolveRequestCause(this.app.core, {
      sessionId: caller.sessionId, originRequestId: caller.originRequestId, requestId: caller.requestId, skillCause: caller.skillCause,
    }) : undefined;
    if (resolved?.skillCause && !caller.skillCause) caller = { ...caller, skillCause: resolved.skillCause };
    return withRequestCaller(currentRequestCaller(), () => this.engine.invokeAction(noteId, name, input as JsonValue | undefined, { ...caller, invocationId:context.executionId, requestId:context.requestId }, { signal: context.signal, progress: value => context.progress(value) }), resolved?.handoff);
  }
  async query(noteId: string, name: string, input: JsonValue, expectedCodeVersion?: string | null, caller: import('./runtime/types').RuntimeCaller = { kind: 'user' }, options?: { signal?: AbortSignal }): Promise<JsonValue> {
    options?.signal?.throwIfAborted();
    this.app.resources.yieldAdmission();
    await this.app.note(noteId);
    this.app.core.dependencies.read(JSON.stringify(['source', `code:${noteId}`]));
    return this.engine.query(noteId, name, input, caller, expectedCodeVersion, options);
  }
  async invoke(noteId: string, action: string, input: unknown, caller: Caller) {
    if (this.app.replay && !caller.replay) caller = {...caller,replay:true};
    // Notes may use this host fact for owner decisions (for example resuming a
    // paused item). It is derived from the exact request, never action input.
    caller = { ...caller, userOrigin: await userOrigin(this.app.core, caller), userRequestStartedAt: await originalUserRequestStartedAt(this.app.core,caller) };
    const identityExpectedCodeVersion = caller.expectedCodeVersionIsImplicit ? undefined : caller.expectedCodeVersion;
    const note = (await this.app.core.getNote(noteId))?.value;
    const releaseApproval = retainEffectApproval(this.app.core, caller);
    try {
      return await this.app.commands.withNoteDependency(undefined, noteId, () => this.invokeCommand(noteId, action, input, {
        ...caller, originRequestId: caller.originRequestId ?? caller.requestId,
        expectedCodeVersion: caller.expectedCodeVersion ?? note?.codeVersion,
      }, identityExpectedCodeVersion));
    } finally { releaseApproval(); }
  }
  private async invokeCommand(noteId: string, action: string, input: unknown, requested: Caller, identityExpectedCodeVersion?: string | null) {
    // A replay copy applies writes to its own data but never reaches outside it.
    const caller: Caller = this.app.replay ? { ...requested, replay: true } : requested;
    const owner = (await this.app.note(noteId)).value;
    if (owner.archived && caller.kind !== 'user' && caller.kind !== 'agent' && caller.kind !== 'action' || !await this.app.core.desktopRunnable(owner.desktopId)) throw new Error('便笺或桌面不可运行');
    const requestId=commandRequestId(caller.requestId??`action:${randomUUID()}`);
    const executionId=`command:${requestId}`;
    const prior=await this.app.core.getExecutionReceipt(executionId);
    let externalFailure: unknown;
    const command=await this.app.commands.invoke({requestId,name:'note.action',noteId,input:{name:action,...(input===undefined?{}:{input:input as JsonValue})}, ...(identityExpectedCodeVersion !== undefined ? {identityExpectedCodeVersion} : {}),
      caller:clean({workOrigin:caller.workOrigin,userOrigin:caller.userOrigin,userRequestStartedAt:caller.userRequestStartedAt,originRequestId:caller.originRequestId,commentSource:caller.commentSource,expectedCodeVersion:caller.expectedCodeVersion,locale:caller.locale,scheduleModel:caller.scheduleModel,scheduleId:caller.scheduleId,kind:caller.kind==='action'?'agent':caller.kind,sessionId:caller.sessionId,skillCause:caller.skillCause,...(caller.dryRun?{dryRun:true}:{}),...(caller.replay?{replay:true}:{})}),
      describe:`${callerSentence(caller)}调用了「${owner.name}」的 ${action}`,
      ...(caller.dryRun?{dryRun:true,retainReceipt:false}:caller.requestId===undefined?{retainReceipt:false}:{})}, error => { if (externalProposal(error)) externalFailure = error; });
    await this.app.commands.wait(command.executionId);
    if (externalFailure) throw externalFailure;
    const receipt=await this.actionAcknowledgement(command.executionId);
    if (!receipt) throw new Error('Command result is unavailable');
    if (!prior && receipt.status==='ambiguous') {
      const row=await this.app.core.getExecutionMeta(command.executionId);
      throw new Error(row?.value.error??'Command outcome requires verification');
    }
    return this.readActionReceipt(receipt,noteId);
  }

  /** Result transport is independent of whether a detached replay fence exists. */
  private async actionAcknowledgement(id: string): Promise<ExecutionReceipt | undefined> {
    const receipt = await this.app.core.getExecutionReceipt(id);
    if (receipt) return receipt;
    const row = await this.app.core.getExecutionMeta(id);
    if (!row) return undefined;
    return { requestId: id, executionId: id, requestHash: '', status: row.value.status, noteId: row.value.noteId, sessionId: row.value.sessionId };
  }

  private async readActionReceipt(receipt: ExecutionReceipt, noteId: string): Promise<unknown> {
    const meta = await this.app.core.getExecutionMeta(receipt.executionId);
    if (meta?.value.noteId && meta.value.noteId !== noteId) throw new Error('requestId 已用于其他 action 输入');
    if (!meta) return actionReceipt(receipt, undefined, receipt.status === 'completed' ? { detailExpired: true } : {});
    if (receipt.status !== 'completed') return actionReceipt(receipt, meta.value.error);
    const detail = await this.app.core.readExecutionDetail(receipt.executionId, { limit: ACTION_RESULT_LIMIT });
    if (detail.expired || meta.value.detailExpired) return actionReceipt(receipt, meta.value.error, { detailExpired: true });
    if (!detail.done) return actionReceipt(receipt, meta.value.error, { detail: detail.text, detailTruncated: true, nextOffset: detail.nextOffset });
    const result = parseStoredResult(detail.text);
    return result.found ? result.value : actionReceipt(receipt, meta.value.error, { detailExpired: true });
  }
  async asset(noteId: string, path: string) {
    const screenshot = /^__checks__\/([\w.-]+)\/(preview|live)\/(compact|compact-dark|phone|expanded|expanded-phone)\.png$/.exec(path);
    if (screenshot) {
      if (['.', '..'].includes(screenshot[1]!)) throw new HttpError(404, '无效候选');
      await this.app.note(noteId);
      return containedFile(resolve(this.app.dataRoot, 'checks', noteId), `${screenshot[1]}/${screenshot[2]}/${screenshot[3]}.png`);
    }
    const candidate = /^__candidate__\/([\w.-]+)\/(.+)$/.exec(path);
    let entryPath: string;
    if (candidate) {
      await this.app.note(noteId);
      if (['.', '..', 'package-cache'].includes(candidate[1]!)) throw new HttpError(404, '无效候选');
      entryPath = resolve(this.app.dataRoot, 'builds', noteId, candidate[1]!, 'output/index.html');
      path = candidate[2]!;
    } else {
      const view = this.engine.getView(noteId);
      if (view.kind !== 'custom' || !view.entryPath) throw new HttpError(404, '便笺没有可用的自定义界面', 'not-found');
      entryPath = view.entryPath;
    }
    const root = await realpath(dirname(entryPath)), file = await containedFile(root, path);
    const parts = relative(root, file).replaceAll('\\', '/').toLowerCase().split('/');
    if (parts.includes('node_modules') || /^(?:actions\.mjs|runtime-dependencies\.json)(?:\.(?:br|gz))?$/.test(parts[0]!))
      throw new HttpError(403, '后台运行时文件不能作为界面资源读取');
    return file;
  }
  async stop(noteId: string, options: { preserveView?: boolean } = {}) {
    await this.app.core.pauseFollowing(noteId);
    await this.codeEdits.cancel(noteId, '便笺已停止');
    // A candidate can be waiting for validation while archive awaits stop.
    // Revoke setup immediately; engine admission and publication checks fence
    // the candidate without waiting for the candidate's provider lane.
    await this.pause(noteId);
    await this.engine.disposeNote(noteId, { drain: false });
    if (options.preserveView === false) { this.setupResumeErrors.delete(noteId); return; }
    const note = (await this.app.note(noteId)).value;
    if (typeof note.activeDirectory === 'string' && typeof note.activeOutput === 'string' && note.codeVersion) {
      let published: ReturnType<typeof activeExecutableContract>;
      try { published = activeExecutableContract(note); }
      catch (error) { this.engine.recordPublishedFailure(noteId, note.codeVersion, error); return; }
      await this.engine.restore({ published, isCurrent: this.publicationIsCurrent(note), ...clean({ stateRef: note.stateRef, noteId, version: note.codeVersion, directory: note.activeDirectory, outputDirectory: note.activeOutput, viewEntry: note.viewEntry, actionsEntry: typeof note.actionsEntry === 'string' ? note.actionsEntry : undefined, enableSetup: false }) });
    }
  }
  /** Configuration actions use the same finite lifecycle as the host settings UI.
   * Never await this from store.update: a state handler may itself be the writer. */
  private queueConfiguration(noteId: string): void {
    if (this.closing) return;
    this.configurationDirty.add(noteId);
    if (this.configurationJobs.has(noteId)) return;
    const task = Promise.resolve().then(async () => {
      do {
        this.configurationDirty.delete(noteId);
        if (this.closing) return;
        const note = (await this.app.note(noteId)).value;
        const runtime = this.engine.getActive(noteId);
        if (!runtime || runtime.version !== note.codeVersion || !runtime.contract.model?.config
          || note.archived || !note.codeVersion || note.followingPaused || !await this.app.core.desktopRunnable(note.desktopId)) return;
        await this.pause(noteId);
        if (this.closing) return;
        // Reads the latest configuration and explicit following/desktop policy.
        const current = (await this.app.note(noteId)).value;
        if (!current.archived && !!current.codeVersion && !current.followingPaused && await this.app.core.desktopRunnable(current.desktopId)) await this.resume(noteId);
      } while (this.configurationDirty.has(noteId));
    }).catch(error => { this.queueDiagnostic(noteId, '便笺配置已保存，后台需要处理', error instanceof Error ? error.message : String(error)); });
    this.configurationJobs.set(noteId, task);
    void task.finally(() => {
      this.configurationJobs.delete(noteId);
      if (!this.closing && this.configurationDirty.has(noteId)) this.queueConfiguration(noteId);
    });
  }

  private async releaseNoteProducers(noteId: string) {
    const holds = this.resourceHolds.get(noteId);
    this.resourceHolds.delete(noteId);
    if (holds?.length) await Promise.allSettled(holds.map(release => Promise.resolve().then(release)));
  }
  private async bindNoteProducers(noteId: string, runtime: { version: string; directory: string; contract?: import('@dsh-workbench/runtime/internal').NoteExecutableContract }) {
    if (this.app.replay) return;
    const previousHolds = this.resourceHolds.get(noteId);
    this.resourceHolds.delete(noteId);
    if (previousHolds?.length) await Promise.allSettled(previousHolds.map(release => Promise.resolve().then(release)));
    const acquiredHolds: Array<() => void | Promise<void>> = [];
    try {
      if (runtime.contract?.resources?.length && this.host.resources?.hold) {
        for (const req of runtime.contract.resources) {
          acquiredHolds.push(await this.host.resources.hold(req, { access: { noteId, version: runtime.version, caller: { kind: 'system' } } }));
        }
      }
      if (acquiredHolds.length) this.resourceHolds.set(noteId, acquiredHolds);
    } catch (error) {
      if (acquiredHolds.length) await Promise.allSettled(acquiredHolds.map(release => Promise.resolve().then(release)));
      throw error;
    }
  }
  async pause(noteId: string) {
    await this.engine.pauseSetup(noteId, () => this.releaseNoteProducers(noteId));
  }
  async resume(noteId: string, eligible?: () => boolean) {
    if (eligible && !eligible()) return;
    const note = (await this.app.note(noteId)).value;
    if (note.archived || !await this.app.core.desktopRunnable(note.desktopId)) throw new Error('便笺或桌面已归档');
    if (note.followingPaused || typeof note.activeDirectory === 'string' && !await this.setupReady(note, note.activeDirectory)) return;
    const hadDiagnostic = !!this.engine.getDiagnostic(noteId);
    let admitted = false;
    await this.engine.resumeSetup(noteId, async version => {
      const live = (await this.app.note(noteId)).value;
      return admitted = !this.closing && (!eligible || eligible()) && live.codeVersion === version && typeof live.activeDirectory === 'string'
        && await this.setupReady(live, live.activeDirectory) && (!eligible || eligible());
    }, runtime => this.bindNoteProducers(noteId, runtime), () => this.releaseNoteProducers(noteId));
    if (!admitted) return;
    if (this.setupResumeErrors.delete(noteId) || hadDiagnostic) { this.app.core.dependencies.source(`code:${noteId}`); this.onCodeChange(noteId); }
  }
  canCancelRunningJob() { return this.jobs.canCancelRunning(); }
  async cancelManagedJob(noteId: string, jobId: string, caller: Caller) {
    const note = await this.app.note(noteId);
    if (!note.value.codeVersion) throw new Error('Managed task publication is unavailable');
    await this.jobs.cancel(jobId, { access: { noteId, version: note.value.codeVersion, caller: { kind: 'user', dryRun: caller.dryRun, replay: caller.replay || this.app.replay } } });
  }

  async runtime(noteId: string, method: string, params: Record<string, unknown>, caller?: Caller): Promise<import("./protocol").NoteRuntimeResult> {
    const note = (await this.app.note(noteId)).value;
    if (note.archived && caller?.kind !== 'user' && caller?.kind !== 'agent' && caller?.kind !== 'action' && !['store.read', 'notes.lookup', 'notes.read', 'db.read', 'db.list'].includes(method)) throw new Error('便笺已收起，后台操作已暂停');
    const access: AccessContext = { noteId, version: note.codeVersion ?? '', caller: { kind: caller?.kind === 'action' ? 'agent' : caller?.kind ?? 'iframe', sessionId: caller?.sessionId, ...(caller?.locale ? {locale:caller.locale} : {}) } };
    // The authenticated parent selects noteId; iframe-provided caller/access is never trusted.
    if(method==='store.read'||method==='store.update'){
      // The same ownership rule actions follow for writes; a view also reads only what it owns.
      if(!canWriteState({id:noteId,stateRef:note.stateRef},params.ref as StoreRef))throw new Error('便笺视图不能访问其他便笺的状态；共享状态须由宿主明确关联');
    }
    if (method.startsWith('db.')) {
      if (caller?.dryRun || caller?.replay || this.app.replay) throw new Error('Private database maintenance is unavailable in replay or trial runs');
      if (!this.host.db) throw new Error('Private database is unavailable');
      if (String(params.key ?? params.prefix ?? '').startsWith('__worka:')) throw new Error('Reserved __worka: database key');
      switch (method) {
        case 'db.read': return await this.host.db.read(text(params.key, 'key'), {access}) ?? null;
        case 'db.list': {
          const page = await this.host.db.list(typeof params.prefix === 'string' ? params.prefix : '', {access, ...(params.cursor === undefined ? {} : {cursor:text(params.cursor,'cursor')}), ...(params.limit === undefined ? {} : {limit:params.limit as number}), ...(params.maxBytes === undefined ? {} : {maxBytes:params.maxBytes as number})});
          return {...page,items:page.items.filter(item=>!item.key.startsWith('__worka:'))};
        }
        case 'db.write': {
          if (params.baseRevision !== null && typeof params.baseRevision !== 'string') throw new Error('db.write requires the current baseRevision, or null for a new record');
          if (!Object.hasOwn(params, 'value')) throw new Error('db.write requires value');
          return this.host.db.write(text(params.key,'key'), params.value as JsonValue, {access, baseRevision:params.baseRevision as string|null});
        }
        case 'db.delete': return this.host.db.delete(text(params.key,'key'), {access,baseRevision:text(params.baseRevision,'baseRevision')});
      }
    }
    switch (method) {
      case 'store.read': return this.host.store.read<JsonValue>(params.ref as StoreRef, { access });
      case 'store.update': return this.host.store.update(params.ref as StoreRef, params.request as never, { access });
      case 'notes.lookup': return this.host.notes.lookup(params.query as never, { access });
      case 'notes.read': return this.host.notes.read(text(params.noteId, 'noteId'), { access });
      default: throw new Error('此能力请在 actions.ts 中使用，由后台管理执行生命周期');
    }
  }
  async close() {
    this.beginClose();
    await this.publicationRecovery?.catch(() => {});
    await this.codeEdits.drain();
    await Promise.allSettled([...this.configurationJobs.values(), this.authorWrites.drain()]);
    await this.jobs.close();
    await this.invocations.close();
    await this.engine.close({ drain: false });
    const remainingHolds = [...this.resourceHolds.values()].flat();
    this.resourceHolds.clear();
    if (remainingHolds.length) await Promise.allSettled(remainingHolds.map(release => Promise.resolve().then(release)));

    await Promise.allSettled([...this.diagnosticWrites]);
    this.setupResumeErrors.clear();
    this.providerRestoreErrors.clear();
  }

  /** Stop accepting new runtime diagnostics before asynchronous teardown starts. */
  beginClose(): void {
    this.closing = true;
    this.configurationDirty.clear();
    this.codeEdits.beginClose();
  }

  private queueDiagnostic(noteId: string, title: string, body: string): void {
    if (this.closing) return;
    // A diagnostic does not change published code. Invalidating the code source
    // here makes a failed query retry its own worker startup indefinitely.
    this.onCodeChange(noteId);
    const task = this.writeDiagnostic(noteId, title, body);
    this.diagnosticWrites.add(task);
    void task.then(
      () => this.diagnosticWrites.delete(task),
      () => this.diagnosticWrites.delete(task),
    );
  }

  private async writeDiagnostic(noteId: string, title: string, body: unknown): Promise<void> {
    if (this.closing) return;
    try {
      await this.app.narrator.internalFailure({ noteId }, title, body);
    } catch (error) {
      this.app.native.logger.error(`便笺诊断通知写入失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function actionReceipt(receipt: ExecutionReceipt, error?: string, detail: Pick<ActionReceipt, 'detail' | 'detailTruncated' | 'detailExpired' | 'nextOffset'> = {}): ActionReceipt {
  return { accepted: true, executionId: receipt.executionId, status: receipt.status, ...(error ? { error } : {}), ...detail };
}
async function exists(path: string) { try { await access(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
function childPath(root: string, name: string) { const path = resolve(root, name); const suffix = relative(root, path); if (isAbsolute(name) || suffix.startsWith('..') || suffix.split('/').includes('node_modules') || suffix.split('/').includes('.git')) throw new Error('文件路径超出作者目录'); return path; }
/** Who pressed the button, in the words of the run's trigger sentence. */
function callerSentence(caller: Caller): string {
  if (caller.skillCause) return 'Skill 连线';
  switch (caller.kind) {
    case 'user': return '你';
    case 'agent': return 'Agent ';
    case 'schedule': return '计划';
    default: return '便笺动作';
  }
}
