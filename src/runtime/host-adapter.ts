import { authorizeEffect, externalRpcProposal, userOrigin } from '../external-actions';
import { requireSameDesktop } from '../note-control';
import { authorizeSchedule } from '../dispatch/schedules';
import { notificationProjector } from '../notification-projection';
import { previewDocumentHost } from '../preview/documents';
import { NoteDocuments } from '../core/note-documents';
import { createHash } from 'node:crypto';
import { RpcError } from './rpc';
import { noteDbQuery, noteDbStatsQuery } from "./db-query";
import { NOTE_RUNTIME_SCOPE, ownCapabilities, type NoteRuntimeScope } from '../application/capabilities';
import { applyOps, type JsonOp } from '../core/json-ops';
import { noteCallHost } from '../note-call';
import { readPublicationIcon } from '../note-metadata';
import { directoryNoteSourceHash, resolveInstalledNoteSource } from '../updates/publication-source';
import { activeExecutableContract, parseExecutableContract, readableExecutableContract } from '../note-capabilities';
import { resolveNoteProviderConnection } from '../note-provider-connection';
import { modelPublicationWrites } from '../note-config';
import { validateNoteStateWrite } from '../note-model-validation';
import { sendAuthorNotification } from '../author-notifications';
import { SdkDecisionService } from '../sdk-decide';
const requireSdkDecisions = () => SdkDecisionService;
/**
 * RuntimeHost adapter binding generated note code to the workbench service.
 * `createRuntimeHost` injects the service at construction; every capability
 * call carries an explicit access context and never trusts iframe-provided
 * caller identity.
 */
import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { AccessContext, JsonObject, JsonValue, ManagedProcess, ManagedProcessSpec, NotificationRecord, NoteSummary, RuntimeHost, ScheduleRecord, StoreRef, StoreSnapshot } from './types';
import type { Caller } from '../application/contracts';
import { clean, isObject, iso, text } from '../service-helpers';
import { mutateWithRetry } from '@dsh-workbench/runtime/internal';
import { executionStatus } from '../execution/status';

/** Explicit application ports; the composition root is never a dependency. */
export interface NoteRuntimeCapabilities extends NoteRuntimeScope {
  readonly executionGuidance?: (sessionId: string) => Promise<{path: string; text: string} | undefined>;
  readonly agentTriggers?: import('../agent-triggers').AgentTriggers;
  readonly core: import('../core/store').CoreStore;
  readonly createNote: (input: Record<string, unknown>, caller: import('../application/contracts').Caller) => ReturnType<typeof import('../note-create').createNote>;
  readonly dataRoot: string;
  readonly decisions?: import('../decision-settings').DecisionSettings;
  readonly dispatch: import('../application/contracts').ApplicationDispatch;
  readonly extensions: import('../extensions').Extensions;
  readonly infer: import('../inference').Inference['run'];
  readonly inference?: import('../inference').Inference;
  readonly narrator: import('../run-narrator').RunNarrator;
  readonly native: import('../harness').HarnessAdapter;
  readonly note: import('../application/queries').WorkbenchQueries['note'];
  readonly notePorts: import('../note-ports').NotePorts;
  readonly noteFiles: import('../note-files').NoteFileHost;
  readonly prepare: import('../application/sessions').SessionApplication['prepare'];
  readonly previews?: import('../preview').PreviewManager | undefined;
  readonly publishNodeEvent: import('../application/node-events').NodeEvents['publishNodeEvent'];
  readonly reconcile: import('../application/sessions').SessionApplication['reconcile'];
  readonly resources: import('../resources/registry').ResourceRegistry;
  readonly scheduler?: import('../core/scheduler').ScheduleEngine | undefined;
  readonly skillEvents: import('../skill-events').SkillEventJournal;
  readonly skillCalls: import('../skill-connection-calls').SkillConnectionCalls;
  readonly skillConnections: import('../skill-connection-model').SkillConnectionRegistry;
  readonly send: import('../application/sessions').SessionApplication['send'];
  readonly work: import('../application/sessions').SessionApplication['work'];
  readonly workspaceRoot: string;
}

// Agent results cross the note bridge. Keep each result read finite even when
// the durable payload has been retained for later chunk reads.
const AGENT_RESULT_LIMIT = 64 * 1024;

export function refKey(ref: StoreRef): string { return typeof ref === 'string' ? text(ref, 'ref') : text(ref.id, 'ref.id'); }

export function parseStoredResult(text: string): { found: true; value: unknown } | { found: false } {
  try { return { found: true, value: JSON.parse(text) }; } catch { return { found: false }; }
}

/**
 * Each note's private database over the CoreStore `note_db` table. Rows are
 * `{owner, value}` keyed `<noteId>/<key>`; the owner always comes from the
 * caller's access, so one note never reaches another's records.
 */
export function noteDbHost(core: NoteRuntimeCapabilities['core']): NonNullable<RuntimeHost['db']> {
  const dbTable = 'note_db';
  const dbOwner = (access: AccessContext | undefined) => {
    const owner = text(access?.noteId, 'noteId');
    if (/[\/\0]/.test(owner)) throw new Error('Invalid note database owner');
    return owner;
  };
  const dbKey = (key: unknown) => {
    const value = text(key, 'key');
    if (value.length > 512 || value.includes('\u0000')) throw new Error('数据库 key 需要 512 个字符以内、不含空字符');
    return value;
  };
  type DbRow = { owner: string; value: JsonValue };
  return {
    read: async (key, { access }) => {
      const owner = dbOwner(access);
      const row = await core.readRecord<DbRow>(dbTable, `${owner}/${dbKey(key)}`);
      if (row && row.value.owner !== owner) throw new Error('Note database owner mismatch');
      return row ? { value: row.value.value, revision: row.revision } : undefined;
    },
    write: async (key, value, { access, baseRevision }) => {
      const owner = dbOwner(access);
      const row = await core.updateRecord<DbRow>(dbTable, `${owner}/${dbKey(key)}`, current => {
        if (current && current.owner !== owner) throw new Error('Note database owner mismatch');
        return { owner, value };
      }, baseRevision === undefined ? {} : { expectedRevision: baseRevision });
      return { revision: row.revision };
    },
    delete: async (key, { access, baseRevision }) => {
      const owner = dbOwner(access), path = `${owner}/${dbKey(key)}`, row = await core.readRecord<DbRow>(dbTable, path);
      if (!row) return false;
      if (row.value.owner !== owner) throw new Error('Note database owner mismatch');
      return core.deleteRecord(dbTable, path, { expectedRevision: baseRevision ?? row.revision });
    },
    list: async (prefix, options) => {
      const { access, includeRevision } = options;
      const owner = dbOwner(access);
      const page = await core.queryRecords<DbRow>(dbTable, noteDbQuery(owner, prefix ? dbKey(prefix) : '', options));
      const items = page.rows.map(row => ({ key: row.key.slice(owner.length + 1), value: row.value.value, ...(includeRevision ? { revision: row.revision } : {}) }));
      return { items, ...(page.nextCursor ? { next: page.nextCursor } : {}) };
    },
    subscribe: (prefix, listener, {access}) => {
      const owner=dbOwner(access), start=`${owner}/${prefix ? dbKey(prefix) : ''}`;
      return core.subscribe('note_db',event=>{if(event.changes.some(change=>change.key.startsWith(start)&&!change.key.startsWith(`${owner}/__worka:`)))listener();});
    },
    stats: (prefix, options) => core.statRecords(dbTable, noteDbStatsQuery(dbOwner(options.access), prefix ? dbKey(prefix) : '', options)),
  };
}

export function createRuntimeHost(ports: NoteRuntimeCapabilities): RuntimeHost {
  const app = ownCapabilities(ports, [NOTE_RUNTIME_SCOPE, 'executionGuidance', 'agentTriggers', 'core', 'createNote', 'dataRoot', 'decisions', 'dispatch', 'extensions', 'infer', 'inference', 'narrator', 'native', 'note', 'notePorts', 'noteFiles', 'prepare', 'previews', 'publishNodeEvent', 'reconcile', 'resources', 'scheduler', 'send', 'skillEvents', 'skillCalls', 'skillConnections', 'work', 'workspaceRoot']);
  const core = app.core;
  const fromAccess = (access?: AccessContext): Caller => ({ workOrigin: access?.caller.workOrigin, userOrigin: access?.caller.userOrigin, userRequestStartedAt: access?.caller.userRequestStartedAt, originRequestId: access?.caller.originRequestId, commentSource: (access?.caller as Pick<Caller, 'commentSource'> | undefined)?.commentSource, dryRun: access?.caller.dryRun, replay: access?.caller.replay, locale: access?.caller.locale, scheduleModel: access?.caller.scheduleModel, scheduleId: access?.caller.scheduleId, kind: access?.caller.kind === 'schedule' ? 'schedule' : 'action', noteId: access?.noteId, sessionId: access?.caller.sessionId, skillCause: access?.caller.skillCause });
  const requireProviderTarget = async (access: AccessContext, input: unknown) => {
    if (!isObject(input) || typeof input.noteId !== 'string') return;
    const note = (await core.getNote(input.noteId))?.value;
    if (!note) return;
    const source = fromAccess(access);
    const caller = access.caller.kind === 'agent' ? {...source, kind:'agent' as const}
      : access.caller.kind === 'user' || access.caller.kind === 'iframe' ? {...source, kind:'user' as const} : source;
    await requireSameDesktop(core, caller, note.desktopId);
  };
  // Providers authorize the real caller. A shared synthetic identity would
  // let a previously authorized reader lend its cached result to another.
  const resourceScope = async (access: AccessContext, request: import('@dsh-workbench/runtime/internal').ResourceRequest) => {
    const provider = /^extension\.([^.]+)\./.exec(request.name)?.[1];
    if (provider) await requireProviderTarget(access, request.input);
    if (request.connection !== undefined && !provider) throw new Error('Only provider resources accept a connection');
    const providerConnection = await resolveNoteProviderConnection(core, access.noteId, request.connection, provider ?? '');
    const {providerConnection: _unbound, ...caller} = access.caller;
    return {workspace:app.workspaceRoot,access:`note:${access.noteId}`,noteId:access.noteId,
      ...(providerConnection ? {providerConnection} : {}),
      caller:clean({...caller,...(providerConnection ? {providerConnection} : {})})};
  };
  const noteSummary = async (id: string, _options?: {access?:AccessContext}): Promise<NoteSummary> => { const note = (await app.note(id)).value; return clean({ id, desktopId: note.desktopId, name: note.name, icon: note.icon ?? undefined, stateRef: note.stateRef, purpose: note.purpose, actions: readableExecutableContract(note)?.actions.map(action => action.name), archived: note.archived, activeVersion: note.codeVersion, codeDirectory: note.codePath }); };
  const schedule = async (id: string): Promise<ScheduleRecord> => { const row = await core.getSchedule(id); if (!row) throw new Error('找不到计划'); const value = row.value; return clean({ modelSelection: value.modelSelection, key: id, when: value.when, noteId: value.target.noteId, prompt: value.target.prompt, action: value.target.action ? { name: value.target.action, input: value.target.input } : undefined, paused: value.paused, dispatchStatus: value.dispatch?.status, nextRunAt: iso(value.dueAt), lastRunAt: iso(value.lastDueAt) }) as ScheduleRecord; };
  const projectNotification = async (value: import('../core/types').NotificationRecord, project = notificationProjector(core, app.notePorts?.tasks)): Promise<NotificationRecord> => clean({ ...await project(value), key: value.key, title: value.title ?? '工作台更新', body: value.body, noteId: value.sourceNoteId, runId: value.sourceExecutionId, status: value.resolved ? 'resolved' : value.unread ? 'unread' : 'read', updatedAt: iso(value.updatedAt) });
  const notification = async (id: string, project = notificationProjector(core, app.notePorts?.tasks)): Promise<NotificationRecord> => { const row = await core.getNotification(id); if (!row) throw new Error('找不到通知'); return projectNotification(row.value,project); };
  const store: RuntimeHost['store'] = {
      readIfRevision: async <T>(ref: StoreRef, known: string) => {
        const read = await core.readRecordIfRevision<T>('states', refKey(ref), known);
        if (read.unchanged) return { unchanged: true as const };
        const row = read.snapshot; if (!row) throw new Error('找不到状态');
        return { snapshot: { value: row.value, revision: row.revision, updatedAt: iso(row.updatedAt), ...(row.origin ? { origin: { chain: [...row.origin.chain], deliveryId: row.origin.deliveryId } } : {}) } };
      },
      read: async <T>(ref: StoreRef): Promise<StoreSnapshot<T>> => { const row = await core.readRecord<T>('states', refKey(ref)); if (!row) throw new Error('找不到状态'); return { value: row.value, revision: row.revision, updatedAt: iso(row.updatedAt), ...(row.origin ? { origin: { chain: [...row.origin.chain], deliveryId: row.origin.deliveryId } } : {}) }; },
      readMany: async <T>(refs: StoreRef[]): Promise<import('./types').StoreReadManyEntry<T>[]> => Promise.all(refs.map(async ref => {
        try { const row = await core.readRecord<T>('states', refKey(ref)); if (!row) throw new Error('找不到状态'); return { ref: refKey(ref), snapshot: { value: row.value, revision: row.revision, updatedAt: iso(row.updatedAt) } }; }
        catch (error) { return { ref: refKey(ref), error: error instanceof Error ? error.message : String(error) }; }
      })),
      // `ops` carries only what changed relative to baseRevision; `owned` means the request was just parsed
      // from a worker, so the store may adopt it without copying.
      update: async <T extends JsonObject>(ref: StoreRef, request: { baseRevision: string; patch?: Partial<T>; ops?: readonly JsonOp[] }, options?: { access?: AccessContext; owned?: boolean }): Promise<StoreSnapshot<T>> => { const cause = options?.access?.caller.skillCause; const row = await core.updateRecord<T>('states', refKey(ref), async current => { if (!request.ops && !isObject(current)) throw new Error('patch 需要对象状态'); const next = request.ops ? applyOps(current, request.ops) : { ...current, ...request.patch }; await validateNoteStateWrite(core, refKey(ref), next); return next as T; }, { expectedRevision: text(request.baseRevision, 'baseRevision'), ...(options?.owned ? { adopt: true } : {}), ...(cause ? { origin: { chain: cause.chain, deliveryId: cause.eventId } } : {}) }); if (options?.access && refKey(ref) === `${options.access.noteId}:config` && row.revision !== request.baseRevision) host.lifecycle?.configurationChanged?.(options.access.noteId); return { value: row.value, revision: row.revision, updatedAt: iso(row.updatedAt), ...(row.origin ? { origin: { chain: [...row.origin.chain], deliveryId: row.origin.deliveryId } } : {}) }; },
      mutate: (ref, fn, options) => mutateWithRetry(store, ref, fn, options),
      subscribe: <T>(ref: StoreRef, listener: (snapshot: StoreSnapshot<T>) => void | Promise<void>) => {
        let closed = false;
        const publish = async (row: { value: T; revision: string; updatedAt: number; origin?: { chain: readonly string[]; deliveryId?: string } }) => { if (!closed) await listener({ value: row.value, revision: row.revision, updatedAt: iso(row.updatedAt), ...(row.origin ? { origin: { chain: [...row.origin.chain], deliveryId: row.origin.deliveryId } } : {}) }); };
        // Initial delivery and later snapshots share one serial callback; intervening changes only mark it dirty.
        const unsubscribe = core.subscribeLatestState<T>(refKey(ref), async row => { if (row) await publish(row); });
        return () => { closed = true; unsubscribe(); };
      },
  };
  const db = noteDbHost(core);
  const files = app.noteFiles;
  const calls = noteCallHost(core, app.skillCalls);
  const sdkDecisions = new (requireSdkDecisions())({
    core,
    native: app.native,
    decisions: app.decisions,
    infer: app.infer,
    reconcileInference: app.inference?.reconcile?.bind(app.inference),
    getWork: id => app.work.get(id),
  });
  const host:RuntimeHost = {
    decide: async (request, options) => sdkDecisions.evaluate(request, {
      scopeKey: `note:${options.access.noteId}`,
      operationId: options.requestId,
      signal: options.signal,
    }) as unknown as JsonValue,
    isUserOrigin: async access => userOrigin(core,{...fromAccess(access),kind:access.caller.kind === 'user' || access.caller.kind === 'iframe' ? 'user' : access.caller.kind === 'agent' ? 'agent' : access.caller.kind === 'schedule' ? 'schedule' : 'action'}),
    authorizeEffect: async (access, proposal) => authorizeEffect(core, access.noteId, {...fromAccess(access), kind: access.caller.kind === 'user' || access.caller.kind === 'iframe' ? 'user' : access.caller.kind === 'schedule' ? 'schedule' : access.caller.kind === 'agent' ? 'agent' : 'action'}, {proposal:proposal && externalRpcProposal(access.noteId,proposal.method,proposal.input,proposal.label)}),
    documents: new NoteDocuments(core),
    admitNative: async (access,mode) => {
      const note = await core.getNote(access.noteId);
      if (!note || note.value.codeVersion !== access.version || mode === 'mutation' && note.value.archived) throw new Error('Note publication is no longer admitted');
      return [{table:'notes',key:note.key,expectedRevision:note.revision}];
    },
    stageEvent: input => app.skillEvents.prepare(input),
    events: { publish: (name, payload, options) => app.publishNodeEvent({ noteId: options.access.noteId, codeVersion: options.access.version,
      name, payload, key: options.key, workOrigin:options.access.caller.workOrigin, cause: options.cause ? { chain: [...options.cause.chain], ...(options.cause.eventId ? { eventId: options.cause.eventId } : {}) } : options.access.caller.skillCause,
      exclusive: options.exclusive, ...(['user','iframe'].includes(options.access.caller.kind) ? {caller:'user' as const} : {}) }) },
    db, files,
    resources: { readPublished: async (request, {access, signal}) => {
      if (!request.name.startsWith('extension.') && !['record.links', 'note.connectedNodes'].includes(request.name)) throw new Error('Queries can only read owned resources');
      if (['note.connectedNodes'].includes(request.name) && (!isObject(request.input) || request.input.noteId !== access.noteId)) throw new Error('Resource belongs to another note');
      return app.resources.readQuery(request, await resourceScope(access, request), signal);
    }, read: async (request, options) => {
      const noteId = options?.access?.noteId;
      if (!noteId || !(request.name.startsWith('extension.') || request.name === 'record.links' || request.name==='note.connectedNodes'
        && typeof request.input==='object' && request.input!==null && !Array.isArray(request.input)
        && request.input.noteId===noteId)) throw new Error('Queries can only read owned resources');
      return app.resources.read(request, await resourceScope(options!.access!, request), options?.signal, options?.revalidate);
    }, hold:async(request,options)=>{
      const noteId=options?.access?.noteId;
      if(!noteId||!request.name.startsWith('extension.'))throw new Error('Background holds require a note-owned extension resource');
      return app.resources.hold(request,await resourceScope(options!.access!, request));
    } },
    extensions: { request: async (extension, method, input = {}, options) => {
      if (options?.access) await requireProviderTarget(options.access, input);
      const providerConnection = await resolveNoteProviderConnection(core, options?.access?.noteId, options?.connection, extension);
      const access = options?.access;
      const session = access?.caller.kind === 'agent' && access.caller.sessionId
        ? (await core.getSession(access.caller.sessionId))?.value : undefined;
      const controlNoteId = access && session && !session.skillConnectionId && session.noteId === access.noteId ? access.noteId : undefined;
      options?.signal?.throwIfAborted();
      return app.extensions.invoke(extension, method, input, { ...fromAccess(options?.access),
        ...(providerConnection ? {providerConnection} : {}),
        ...(controlNoteId ? {controlNoteId} : {}),
        kind: options?.access?.caller.kind === 'user' || options?.access?.caller.kind === 'iframe' ? 'user' : options?.access?.caller.kind === 'agent' ? 'agent' : fromAccess(options?.access).kind }, options?.signal);
    } },
    store,
    agent: {
      guidance: async (request, options) => {
        if (request.name !== 'execution') throw new Error('Unknown agent guidance');
        const session = (await core.getSession(text(request.sessionId, 'sessionId')))?.value;
        if (!options?.access?.noteId || session?.noteId !== options.access.noteId)
          throw new Error('Guidance session does not belong to this note');
        return app.executionGuidance?.(session.id);
      },
      infer: (request, options) => app.infer(request,fromAccess(options?.access)),
      prepare: async (request, options) => app.prepare(clean({ ...request, noteId: request.noteId ?? options?.access?.noteId }), fromAccess(options?.access)),
      run: async (request, options) => {
        // The worker's flag may tighten admission, never waive the host-resolved caller's budget.
        const automatic = request.automatic === true || options?.access?.caller.kind !== 'user';
        if (automatic) {
          if (!app.agentTriggers) throw new RpcError('自动续作缺少宿主预算', 'agent-budget-exhausted', { confirmedNotDispatched: true });
          await app.agentTriggers.admitFollowup(options?.access?.noteId, request.requestId);
        }
        const result = await app.send(clean({ ...request, content: request.prompt + (request.input === undefined ? '' : `\n\n输入资料：${JSON.stringify(request.input)}`) }), fromAccess(options?.access));
        return { id: result.runId, sessionId: result.sessionId, status: 'accepted' };
      },
      followup: async (id, input, options) => {
        const run = await core.getExecutionMeta(id);
        if (!run?.value.sessionId) throw new Error('找不到运行会话');
        const ownerId = options?.access?.noteId;
        const session = (await core.getSession(run.value.sessionId))?.value;
        if (!ownerId || (run.value.noteId ?? session?.noteId) !== ownerId) throw new Error('续作会话不属于当前便笺');
        const requestId = options?.requestId ?? `followup:${createHash('sha256').update(JSON.stringify([ownerId, id, input])).digest('hex')}`;
        if (options?.access?.caller.kind !== 'user') {
          if (!app.agentTriggers) throw new RpcError('自动续作缺少宿主预算', 'agent-budget-exhausted', { confirmedNotDispatched: true });
          await app.agentTriggers.admitFollowup(ownerId, requestId);
        }
        const result = await app.send({ sessionId: run.value.sessionId, requestId, content: typeof input === 'string' ? input : JSON.stringify(input) }, fromAccess(options?.access));
        return { id: result.runId, sessionId: result.sessionId };
      },
      result: async <T>(id: string, options?: { wait?: boolean }): Promise<import('./types').AgentResult<T>> => {
        let row = await core.getExecutionMeta(id);
        if (!row) throw new Error('找不到运行');
        // Missing live evidence is a read-only unknown, including during native
        // admission. Only an already uncertain durable receipt enters recovery.
        if ((['ambiguous', 'unknown'].includes(row.value.status)
          || (row.value.activeContinuationId && !['completed', 'failed', 'cancelled'].includes(row.value.status)))
          && !app.work.has(id)) {
          await app.reconcile(id);
        }
        if (options?.wait !== false) await app.work.get(id);
        row = await core.getExecutionMeta(id);
        if (!row) throw new Error('找不到运行');
        const observation = {
          requestActivity: (sessionId: string, requestId: string, afterSeq?: number) => app.native.requestActivity(sessionId, requestId, afterSeq),
          needsInput: (sessionId: string) => app.native.interactions().some(item => item.sessionId === sessionId),
        };
        const run = row.value;
        const detail = await core.readExecutionDetail(id, { limit: AGENT_RESULT_LIMIT });
        const expired = detail.expired || run.detailExpired === true;
        const parsed = !expired && detail.done && detail.text ? parseStoredResult(detail.text) : undefined;
        const result = parsed?.found ? parsed.value : undefined;
        const resultObject = isObject(result) ? result : undefined;
        const observed = executionStatus(run, observation);
        const status = observed === 'cancel-requested' ? 'running' : observed;
        return clean({ runId: id, interrupted: run.hostInterrupted === true, status, text: resultObject && typeof resultObject.text === 'string' ? resultObject.text : typeof result === 'string' ? result : undefined, ...(parsed?.found && detail.done ? { value: result } : {}), ...(expired ? { detailExpired: true } : !detail.done ? { detail: detail.text, detailTruncated: true, detailNextOffset: detail.nextOffset } : {}), error: run.error }) as import('./types').AgentResult<T>;
      },
      stop: async id => { await app.dispatch('run.stop', { runId: id }, { kind: 'action' }); return { accepted: true }; },
    },
    notes: {
      query: calls.query, call: calls.call,
      lookup: async (query,options) => {
        const exact=query.id ? await core.getNote(query.id) : undefined;
        const notes=query.id ? (exact ? [exact] : []) : await core.listNotes({ query: query.text, desktopId: query.desktopId });
        return Promise.all(notes.filter(row => (!query.desktopId || row.value.desktopId===query.desktopId) && (!query.stateRef || row.value.stateRef === refKey(query.stateRef))).slice(0,Math.min(100,Math.max(1,query.limit ?? 100))).map(row => noteSummary(row.key,options)));
      },
      read: noteSummary,
      create: async (input, options) => { const note = await app.createNote(clean({ ...input, stateRef: input.stateRef && refKey(input.stateRef) }), fromAccess(options?.access)); return noteSummary(note.id); },
      activate: async (id, code) => {
        const icon = await readPublicationIcon(code.directory);
        const contract = code.actionsEntry ? parseExecutableContract(code.contract) : undefined;
        const current = (await core.getNote(id))!;
        const effectiveOrigin = code.installedSource ?? await resolveInstalledNoteSource(current.value).catch(() => undefined);
        const activeSourceHash = effectiveOrigin ? await directoryNoteSourceHash(code.directory, effectiveOrigin.kind) : undefined;
        const patch = clean({icon,
          ...(contract ? {capabilityContract:{...contract,codeVersion:code.version} as unknown as JsonValue} : {}),
          ...(code.authorDirectory ? {codePath:code.authorDirectory} : {}),
          ...(code.installedSource ? {installedSource:code.installedSource as unknown as JsonValue} : {}),
          ...(activeSourceHash ? {activeSourceHash} : {}),
          ...(code.officialProvenance ? {officialTemplate:code.officialProvenance.template,...(code.officialProvenance.source ? {templateSource:code.officialProvenance.source} : {})} : {}),codeVersion:code.version,
          activeDirectory:code.directory,activeOutput:dirname(code.viewEntry ?? code.actionsEntry ?? resolve(code.directory,'output/index.html')),viewEntry:code.viewEntry,actionsEntry:code.actionsEntry});
        const state = await core.readRecord<JsonValue>('states', current.value.stateRef);
        if (!state) throw new Error('Note state is missing');
        const config = await core.readRecord<JsonValue>('states', `${id}:config`);
        const writes = contract ? modelPublicationWrites(current.value, contract, state, config, code.dataCommit?.writes) : [...code.dataCommit?.writes ?? []];
        const publication = contract ? await host.documents!.preparePublication({noteId:id,dataVersion:contract.update!.dataVersion,
          collections:contract.model?.collections ?? {},source:code.dataCommit?.documents,checks:code.dataCommit?.options.checks?.map(check => ({...check,expectedRevision:check.expectedRevision === null ? null : String(check.expectedRevision)}))}) : undefined;
        // A static publication cannot discard a model, even if its metadata was lost.
        if (!contract && (current.value.actionsEntry || current.value.capabilityContract || await core.readRecord('note_db', `${id}/$documents/model`)))
          throw new Error('静态候选不能替换已发布的数据模型');
        const { actionsEntry: _oldActionsEntry, capabilityContract: _oldContract, viewEntry: _oldViewEntry, actions: _oldActions, requiredConfigFields: _oldRequired, ...previous } = current.value;
        let committed = false;
        try {
          await core.commitRecords([...writes,...publication?.writes ?? [],{table:'notes',key:id,expectedRevision:current.revision,value:{...previous,...patch,updatedAt:Date.now()}}], {
            ...code.dataCommit?.options,
            verify: async () => { await code.dataCommit?.options.verify?.(); await publication?.assertCurrent(); },
            checks: [...publication?.checks ?? [...code.dataCommit?.options.checks ?? [],{table:'note_db',key:`${id}/$documents/model`,expectedRevision:null}],{table:'states',key:current.value.stateRef,expectedRevision:state.revision},{table:'states',key:`${id}:config`,expectedRevision:config?.revision ?? null}],
          });
          committed = true;
        } finally { if (!committed) await publication?.abort(); }
        // Publication has committed; cleanup is best-effort.
        await publication?.complete().catch(error => app.native.logger.error(`Native data cleanup pending: ${String(error)}`));
        return noteSummary(id);
      },
      archive: async id => { await app.dispatch('note.archive', { noteId: id }, { kind: 'action' }); return { archived: true }; },
      restore: async id => { await app.dispatch('note.restore', { noteId: id }, { kind: 'action' }); return { archived: false }; },
    },
    schedules: {
      upsert: async (key, spec, options) => {
        const access = options?.access;
        const caller: Caller = access ? {...fromAccess(access),kind:'action'} : {kind:'user'};
        const current = await core.getSchedule(key);
        await authorizeSchedule(app, caller, current?.value.target);
        const target = clean({workOrigin:caller.workOrigin ?? current?.value.target.workOrigin, noteId:spec.noteId ?? access?.noteId, prompt:spec.prompt, action:spec.action?.name, input:spec.action?.input});
        await authorizeSchedule(app, caller, target);
        await core.upsertSchedule(key, clean({modelSelection:spec.modelSelection, when:spec.when, target, paused:spec.paused, notify:spec.notify}) as never, {
          expectedRevision:current?.revision ?? null,
          reevaluateScheduleOrigin:spec.noteId !== undefined || spec.action !== undefined,
          scheduleUserOrigin:await userOrigin(core,{...fromAccess(access),kind:access?.caller.kind === 'user' || access?.caller.kind === 'iframe' ? 'user' : access?.caller.kind === 'agent' ? 'agent' : access?.caller.kind === 'schedule' ? 'schedule' : 'action'}),
        });
        return schedule(key);
      },
      get: async (key, options) => {
        const row=await core.getSchedule(key); if (!row) return undefined;
        await authorizeSchedule(app, options?.access ? {...fromAccess(options.access),kind:'action'} : {kind:'user'}, row.value.target);
        return schedule(key);
      },
      list: async options => {
        const caller: Caller = options?.access ? {...fromAccess(options.access),kind:'action'} : {kind:'user'};
        const rows=(await core.listSchedules()).filter(row => !options?.noteId || row.value.target.noteId === options.noteId);
        const allowed=await Promise.all(rows.map(async row=>{try {await authorizeSchedule(app,caller,row.value.target);return true;} catch {return false;}}));
        return Promise.all(rows.filter((_,index)=>allowed[index]).map(row=>schedule(row.key)));
      },
      pause: async (key, options) => {
        const row=await core.getSchedule(key); await authorizeSchedule(app,options?.access ? {...fromAccess(options.access),kind:'action'} : {kind:'user'},row?.value.target);
        await core.pauseSchedule(key,{expectedRevision:row?.revision ?? null}); return schedule(key);
      },
      resume: async (key, options) => {
        const row=await core.getSchedule(key); await authorizeSchedule(app,options?.access ? {...fromAccess(options.access),kind:'action'} : {kind:'user'},row?.value.target);
        await core.resumeSchedule(key,{expectedRevision:row?.revision ?? null}); return schedule(key);
      },
      retry: async (key, options) => {
        const row=await core.getSchedule(key); await authorizeSchedule(app,options?.access ? {...fromAccess(options.access),kind:'action'} : {kind:'user'},row?.value.target);
        if (!app.scheduler) throw new Error('计划引擎尚未就绪'); await app.scheduler.retrySchedule(key,{expectedRevision:row?.revision ?? null}); return schedule(key);
      },
      remove: async (key, options) => {
        const row=await core.getSchedule(key); await authorizeSchedule(app,options?.access ? {...fromAccess(options.access),kind:'action'} : {kind:'user'},row?.value.target);
        return {removed:await core.deleteSchedule(key,{expectedRevision:row?.revision ?? null})};
      },
    },
    notifications: {
      send: async (input, options) => {
        const caller = options?.access?.caller;
        if (caller?.dryRun || caller?.replay) throw new Error('试跑或回放不能发送通知');
        const sent = await sendAuthorNotification(core, input, { noteId: options?.access?.noteId, sessionId: caller?.sessionId, requestId: options?.requestId, originRequestId: caller?.originRequestId ?? caller?.requestId });
        return { id: sent.id, href: sent.href };
      },
      archive: async (key, options) => { await core.archiveNotification(key, options); return notification(key); },
      clear: async (key, options) => { await core.clearNotification(key, options); return notification(key); },
      // A note author's own notification: also a finished run, so it shows on the timeline.
      upsert: async (spec, options) => {
        const caller = options?.access?.caller;
        const sender = caller && caller.kind !== 'user' && caller.kind !== 'iframe' ? {sessionId:caller.sessionId,requestId:caller.invocationId ?? caller.requestId,originRequestId:caller.originRequestId ?? caller.requestId} : {};
        const sent = await app.narrator.authorNotice(clean({ key: spec.key, kind: spec.kind, occurrenceId: spec.occurrenceId, summary: spec.summary, unread: spec.status ? spec.status === "unread" : undefined, resolved: spec.status ? spec.status === "resolved" : undefined, title: spec.title, body: spec.body ?? '', sourceNoteId: spec.noteId ?? options?.access?.noteId, sourceExecutionId: spec.runId, target: spec.target }),sender);
        return projectNotification(sent.value);
      },
      markRead: async (key, options) => { await core.markNotificationRead(key, options); return notification(key); },
      resolve: async (key, options) => { await core.resolveNotification(key, options); return notification(key); },
      list: async options => { const project = notificationProjector(core, app.notePorts?.tasks); return Promise.all((await core.listNotifications({ includeResolved: options?.includeResolved })).filter(row => !options?.noteId || row.value.sourceNoteId === options.noteId).map(row => notification(row.key, project))); },
    },
    previews: {
      command:async(name,input,options)=>{
        const access=options?.access;if(!access?.noteId)throw Error('Preview command requires note identity');
        const note=(await app.note(access.noteId)).value;
        const ctx={...host,note:{id:access.noteId,version:note.codeVersion??'',stateRef:note.stateRef},caller:access.caller,
          documents:previewDocumentHost(host,core,access),
          events:{publish:(...args:Parameters<NonNullable<RuntimeHost['events']>['publish']>)=>host.events!.publish(args[0],args[1],{...args[2],access})},
          store:{...host.store,update:(ref:any,request:any)=>host.store.update(ref,request,{access})},
          observePreview:(key:string,listener:(record:any)=>void)=>app.resources.subscribe({name:'preview.get',input:{key}}, {workspace:app.workspaceRoot,access:`note:${note.id}`,noteId:note.id},snapshot=>{if(snapshot.data)listener(snapshot.data);}),
        } as unknown as import('../domain-ports/preview-workflow').PreviewWorkflowContext;
        return app.notePorts.preview.command(name,input,ctx);
      },
      start: async (request, options) => {
        if (!app.previews) throw new Error('预览服务未就绪');
        return clean((await app.previews.start({ ...request, cwd: text(request.cwd, 'cwd'), url: text(request.url, 'url'), revision: text(request.revision, 'revision'), noteId: request.noteId ?? options?.access?.noteId })).value) as never;
      },
      get: async key => (await app.previews?.get(key))?.value as never,
      list: async options => (await app.previews?.list() ?? []).filter(row => !options?.noteId || row.value.noteId === options.noteId).map(row => row.value) as never,
      stop: async key => { await app.previews?.stop(key); return { accepted: true }; },
      remove: async key => ({ removed: await app.previews?.remove(key) ?? false }),
    },
    subprocess: { spawn: (spec, options) => spawnManagedProcess(app, spec, options?.access) },
  };
  return host;
}

async function spawnManagedProcess(app: NoteRuntimeCapabilities, spec: ManagedProcessSpec, context?: AccessContext): Promise<ManagedProcess> {
  const note = context ? (await app.note(context.noteId)).value : undefined;
  const cwd = spec.cwd ?? note?.codePath ?? app.workspaceRoot;
  const workspaceRoot = await managedProcessWorkspaceRoot(app.dataRoot, note?.id, note?.codePath, spec, cwd);
  const handle = await app.native.spawn({ argv: [text(spec.command, 'command'), ...spec.args], cwd, env: spec.env, graceMs: 3000, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' } }, workspaceRoot, { network: spec.network });
  return managedHandle(handle);
}
/** A verification worker can write only its own candidate tree, never the running author directory. */
export async function spawnValidationWorker(app: NoteRuntimeCapabilities,spec: ManagedProcessSpec,directory: string): Promise<ManagedProcess> {
  const handle=await app.native.spawn({argv:[spec.command,...(spec.args??[])],cwd:directory,env:spec.env,graceMs:3000,stdio:{stdin:'pipe',stdout:'pipe',stderr:'pipe'}},directory,{network:spec.network});
  return managedHandle(handle);
}
function managedHandle(handle: Awaited<ReturnType<NoteRuntimeCapabilities['native']['spawn']>>): ManagedProcess {
  let inputError: Error | undefined;
  handle.stdin!.on('error', error => { inputError = error; });
  return { stdin: { write: chunk => new Promise<void>((resolve, reject) => {
    if (inputError) { reject(inputError); return; }
    handle.stdin!.write(chunk, error => error ? reject(error) : resolve());
  }), end: () => { if (!handle.stdin!.destroyed) handle.stdin!.end(); } }, stdout: handle.stdout!, stderr: handle.stderr, wait: async () => { const result = await handle.done; return clean({ code: result.exitCode, signal: result.signal ?? undefined }); }, kill: async () => { handle.terminate(); await handle.waitForExit(); } };
}

/** Local user-owned grant. Note source cannot widen its writable sandbox, and external root checks run outside the host threadpool. */
export async function managedProcessWorkspaceRoot(dataRoot: string, noteId: string | undefined, noteCodePath: string | undefined, spec: ManagedProcessSpec, cwd: string): Promise<string> {
  const fallback = noteCodePath ?? cwd;
  if (!noteId || !isAbsolute(spec.command)) return fallback;
  let grants: unknown;
  try { grants = JSON.parse(await readFile(resolve(dataRoot, 'managed-process-roots.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw error; }
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) return fallback;
  const grant = (grants as Record<string, unknown>)[noteId];
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) return fallback;
  const { root, command } = grant as Record<string, unknown>;
  if (typeof root !== 'string' || typeof command !== 'string' || !isAbsolute(root) || !isAbsolute(command)) return fallback;
  const { defaultExternalFs } = await import('../external-fs');
  const [trustedRoot, trustedCommand, actualCwd, actualCommand] = await defaultExternalFs().realpathAll([root, command, cwd, spec.command], 3_000);
  const commandWithinRoot = relative(trustedRoot!, trustedCommand!);
  return trustedRoot === actualCwd && trustedCommand === actualCommand && commandWithinRoot && !commandWithinRoot.startsWith('..') && !isAbsolute(commandWithinRoot) ? trustedRoot! : fallback;
}
