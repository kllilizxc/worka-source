import { readHomeSettings } from '../home-settings';
import { notificationOwners, notificationSessionFields, currentNotificationSession, nativeInputExecution } from '../notification-owner';
import { callerDesktop } from '../note-control';
import { projectNoteTriggers } from './trigger-projection';
import { HttpError } from '../http/status-error';
import { notificationProjector } from '../notification-projection';
import { isListedSession } from '../session-list-visibility';
import type { Caller } from './contracts';
import type { CoreStore } from '../core/store';
import type { NoteRecord, NotificationMetadata, RecordSnapshot, SessionRef } from '../core/types';
import type { HarnessAdapter } from '../harness';
import type { SnapshotSection } from '../protocol';
import type { PreviewManager } from '../preview';
import type { NotePorts } from '../note-ports';
import type { NoteContracts } from '../note-contract';
import type { SkillConnectionRegistry } from '../skill-connection-model';
import type { SkillConnectionActivity } from '../skill-connection-activity';
import { clean, iso, optionalText, sessionParentId, errorMessage } from '../service-helpers';
import { dependencyKey } from '../core/query-dependencies';
import { isEndedNotification } from '../core/notification-index';
import { interactionView, activeExecutionsByNote, latestExecutionsByNote, noteView as projectNoteView, runView, RUN_DETAIL_LIMIT, RUN_LIST_LIMIT, isInternalSchedule, scheduleView, type ExecutionMeta } from '../view-projections';
import { excludeSessionCursor, sessionPage } from './session-page';
import { sessionCurrentStatus } from '../session-current-status';
import { briefReply } from '../reply-fold';
export interface QueryCapabilities {
  readonly core: Pick<CoreStore, 'dependencies' | 'getExecutionMeta' | 'getCanvas' | 'getNote' | 'getSession' | 'listNotes' | 'listNotifications' | 'listNotificationProjected' | 'listOpenInputNotifications' | 'activeNotificationSessionIds' | 'unreadSessionIds' | 'listRecords' | 'queryExecutionMeta' | 'queryRecords' | 'sessionChanges' | 'getLayout' | 'readRecord' | 'readProjected' | 'readStateDisplay'>;
  readonly interactions: HarnessAdapter['interactions'];
  readonly questionProjectionReady?: HarnessAdapter['questionProjectionReady'];
  readonly ensureQuestionInteractions?: HarnessAdapter['ensureQuestionInteractions'];
  readonly attentionPending?: HarnessAdapter['attentionPending'];
  readonly sessionInputs?: Pick<import('../session-inputs').SessionInputs, 'homeAttention'> & Partial<Pick<import('../session-inputs').SessionInputs, 'openSessionIds'>>;
  readonly isRunning: (sessionId: string) => boolean;
  readonly hasQueuedInput?: (sessionId: string) => boolean;
  readonly runningSessionIds?: () => readonly string[];
  readonly requestActivity: HarnessAdapter['requestActivity'];
  readonly previews: () => PreviewManager | undefined;
  readonly tasks: NotePorts['tasks'];
  readonly discovery: Pick<NotePorts['discovery'], 'search'>;
  readonly contracts: Pick<NoteContracts, 'describe'>;
  readonly skillConnections: Pick<SkillConnectionRegistry, 'list'>;
  readonly skillActivity: Pick<SkillConnectionActivity, 'list'>;
  readonly jobCancellation: () => { available: boolean; running: boolean };
  readonly workspaceRoot: string;
  readonly logger?: Pick<HarnessAdapter['logger'], 'warn'>;
}
/** Read models are independent of the service graph and cannot start work. */
export class WorkbenchQueries {
  private readonly unblockFailures = new Map<string,string>();
  constructor(private readonly host: QueryCapabilities) {}
  async note(id: string) {
    const row = await this.host.core.getNote(id);
    if (!row) throw new HttpError(404, '找不到便笺');
    return row;
  }
  async noteView(
    row: RecordSnapshot<NoteRecord>,
    latestRun?: RecordSnapshot<ExecutionMeta> | null,
    options: { readonly includeState?: boolean; readonly activeRun?: RecordSnapshot<ExecutionMeta> | null } = {},
  ) {
    return projectNoteView(this.host.core, this.host.previews(), row, latestRun, { ...options, projectRun: run => this.runView(run), requestActivity: run => this.requestActivity(run) });
  }
  private requestActivity(run: ExecutionMeta) {
    if (run.kind !== 'agent' || !run.sessionId) return undefined;
    const targetId = typeof run.activeContinuationId === 'string' && run.activeContinuationId ? run.activeContinuationId : run.id;
    return this.host.requestActivity(run.sessionId, targetId, targetId === run.id ? run.nativeRecoveryAfterSeq : undefined);
  }
  activeExecutionsByNote(noteIds: readonly string[]) { return activeExecutionsByNote(this.host.core, noteIds, run => this.requestActivity(run)); }
  runView(run: ExecutionMeta) {
    return runView(run, { detailLimit: RUN_DETAIL_LIMIT, observation: {
      requestActivity: (sessionId, requestId, afterSeq) => this.host.requestActivity(sessionId, requestId, afterSeq),
      needsInput: sessionId => this.host.interactions().some(item => item.sessionId === sessionId),
    } });
  }
  async discover(input: Record<string, unknown>, caller: Caller) {
    const session = caller.sessionId ? await this.host.core.getSession(caller.sessionId) : undefined;
    const currentNoteId = caller.noteId ?? session?.value.noteId;
    const query = optionalText(input.query)?.trim().toLowerCase() ?? '';
    const offset = typeof input.offset === 'number' && Number.isFinite(input.offset) ? Math.max(0, Math.trunc(input.offset)) : 0;
    const desktopId = await callerDesktop(this.host.core, caller);
    const scoped = caller.kind === 'agent' || caller.kind === 'action' && !!caller.noteId;
    if (scoped && !desktopId) throw new HttpError(403, '对象不属于当前桌面');
    const notes = await this.host.core.listNotes({ includeArchived: input.includeArchived === true, ...(scoped ? {desktopId} : {}) });
    const links = await this.host.skillConnections.list(scoped ? desktopId : undefined);
    const descriptions = await Promise.all(notes.map(({value}) => this.host.contracts.describe(value.id)));
    const documents = query ? await this.host.discovery.search(query, caller, notes.map(({value}, i) => ({id:value.id, authoredName:descriptions[i]?.skill?.authoredName, queries:descriptions[i]?.capabilities?.queries.map(item => item.name) ?? []}))) : { candidates: [], incomplete: false };
    // Return references, never whole state, source payloads or execution history.
    const candidates = [
      ...notes.map(({ value: n }, i) => clean({ kind: 'note', id: n.id, title: n.name.slice(0, 160), purpose: n.purpose?.slice(0, 320), cwd: n.cwd, skills: n.skills,
        contract: { status: descriptions[i]!.status, skill: descriptions[i]!.skill, describe: { method: 'note.describe', input: { noteId: n.id } } }, conversationRole: n.conversationRole ?? 'note', stateRef: n.stateRef, current: n.id === currentNoteId, read: { method: 'note.read', input: { noteId: n.id } } })),
      ...links.map(link => ({ kind: 'connection', id: link.id, title: link.name.slice(0, 160), nodeIds: link.nodeIds, enabled: link.enabled,
        current: link.nodeIds.includes(currentNoteId ?? ''), read: { method: 'connection.get', input: { id: link.id } } })),
    ].filter(item => !query || JSON.stringify(item).toLowerCase().includes(query)).sort((a,b) => Number(b.current) - Number(a.current));
    const results = [...candidates, ...documents.candidates];
    return { currentNoteId, workspaceRoot: this.host.workspaceRoot, candidates: results.slice(offset, offset + 25), total: results.length,
      nextOffset: offset + 25 < results.length ? offset + 25 : null,
      scope: `便笺及连线元信息与可访问的登记资料文本和路径的有界搜索${documents.incomplete ? '（搜索未完成）' : ''}；无匹配不代表资料或业务对象不存在。按引用读取原文；document 是快照，必要时调用 refreshDocument。` };
  }
  /** One-shot tooling projection. Live UI sections are independent resources. */
  async snapshot(desktopId?: string, sections?: readonly SnapshotSection[], options: { readonly notificationMetadataOnly?: boolean; readonly currentSessionId?: string; readonly sessionCursor?: string } = {}): Promise<import("../protocol").WorkbenchSnapshot> {
    const want = (section: SnapshotSection) => !sections || sections.includes(section);
    if (want('notes') || want('sessions') || want('runs')) this.host.core.dependencies.read(dependencyKey('source', 'native'));
    const desktopNotes = desktopId ? await this.host.core.listNotes({ includeArchived: true, desktopId }) : undefined;
    const desktopNoteIdsForQuery = new Set(desktopNotes?.filter(note => !note.value.archived).map(note => note.key));
    const [notes, canvas, page, schedules, notifications, executions] = await Promise.all([
      want('notes') ? desktopNotes ?? this.host.core.listNotes({ includeArchived: true }) : undefined,
      want('notes') || want('groups') ? this.host.core.getCanvas(desktopId, desktopNotes?.map(note => note.key)) : undefined,
      want('sessions') ? sessionPage(this.host.core,desktopId,[...desktopNoteIdsForQuery],options.sessionCursor) : undefined,
      want('schedules') ? this.host.core.listRecords<import('../core/types').ScheduleRecord>('schedules', { ...(desktopId ? { indexes: [{ field: 'target.noteId', value: undefined }, ...[...desktopNoteIdsForQuery].map(value => ({ field: 'target.noteId', value }))] } : {}), where: row => !desktopId || (!row.target.noteId && !row.target.sessionId && (!row.target.desktopId || row.target.desktopId === desktopId)) || !!row.target.noteId && desktopNoteIdsForQuery.has(row.target.noteId) }) : undefined,
      want('notifications') ? options.notificationMetadataOnly
        ? this.host.core.listNotificationProjected(value => isEndedNotification(value) ? undefined : value)
        : this.host.core.listNotifications() : undefined,
      want('runs') ? this.host.core.queryExecutionMeta({ ...(desktopId ? { noteIds: [...desktopNoteIdsForQuery] } : {}), limit: RUN_LIST_LIMIT }) : undefined,
    ]);
    const sessionRows = new Map((page?.rows ?? []).map(row=>[row.key,row]));
    // First page/current-session observation uses the same sequenced native
    // question cache as notification recovery. Each session is attempted once;
    // failed reads remain unknown until an actual reconnect, not re-polled.
    if (want('sessions') && this.host.ensureQuestionInteractions) {
      const visible = new Set((page?.rows ?? []).map(row=>row.key));
      if (options.currentSessionId) visible.add(options.currentSessionId);
      await this.host.ensureQuestionInteractions(visible);
    }
    const interactions=this.host.interactions();
    const settings = readHomeSettings(this.host.core);
    const homeEnabled=(await settings).enabled;
    const openInputNotices = want('sessions') && homeEnabled ? await this.host.core.listOpenInputNotifications() : [];
    const unblockFacts = new Map<string, import('../session-notification-policy').SessionTaskUnblock[]>();
    if (want('sessions') && !options.sessionCursor) {
      const ids = new Set(interactions.map(item=>item.sessionId));
      for(const id of await this.host.core.unreadSessionIds())ids.add(id);
      for(const id of await this.host.core.activeNotificationSessionIds())ids.add(id);
      for(const id of this.host.runningSessionIds?.() ?? [])ids.add(id);
      if (options.currentSessionId) ids.add(options.currentSessionId);
      for (const id of await this.host.sessionInputs?.openSessionIds?.() ?? []) ids.add(id);
      if (desktopId) {
        const desktop = await this.host.core.readRecord<import('../core/types').DesktopRecord>('desktops',desktopId);
        if (desktop?.value.homeSessionId) ids.add(desktop.value.homeSessionId);
        for (const note of desktopNotes ?? []) for (const id of [note.value.mainSessionId,note.value.sourceSessionId]) if (id) ids.add(id);
        let cursor:string|undefined;
        do {
          const placed = await this.host.core.queryRecords<SessionRef>('sessions', {indexedOnly:true,limit:1000,
            filters:[{field:'desktopId',value:desktopId},{field:'canvasPosition.x',op:'ne',value:undefined}],
            orderBy:{field:'canvasPosition.x',direction:'desc'},...(cursor?{cursor}:{})});
          for (const row of placed.rows) sessionRows.set(row.key,row);
          cursor=placed.nextCursor;
        } while(cursor);
      }
      if (homeEnabled) {
        for (const row of openInputNotices) if (row.value.sourceSessionId) ids.add(row.value.sourceSessionId);
        const candidates=(desktopNotes ?? await this.host.core.listNotes({includeArchived:true})).filter(note=>!note.value.archived);
        for(let offset=0;offset<candidates.length;offset+=4) await Promise.all(candidates.slice(offset,offset+4).map(async note=>{
          try {
            this.host.core.dependencies.index('note_db','owner',note.key);
            this.host.core.dependencies.record('states',note.value.stateRef);
            this.host.core.dependencies.record('states',`${note.key}:config`);
            const facts=await this.host.tasks?.unblocks?.(note.key) ?? [];
            unblockFacts.set(note.key,[...facts]);
            for(const fact of facts) if(fact.sourceNoteId===note.key) ids.add(fact.sessionId);
            this.unblockFailures.delete(note.key);
          } catch(error) {
            const message=errorMessage(error);
            if(this.unblockFailures.get(note.key)!==message)this.host.logger?.warn(`Cannot read Todo unblock facts for ${note.key}: ${message}`);
            this.unblockFailures.set(note.key,message);
            if(this.unblockFailures.size>64)this.unblockFailures.delete(this.unblockFailures.keys().next().value!);
          }
        }));
      }
      await Promise.all([...ids].map(async id=>{
        const row=await this.host.core.getSession(id);
        if(row) sessionRows.set(row.key,row);
        const current=await currentNotificationSession(this.host.core,id);
        if(current && current.id!==id) {
          const next=await this.host.core.getSession(current.id);
          if(next)sessionRows.set(next.key,next);
        }
      }));
    }
    const sessions = want('sessions') ? [...sessionRows.values()] : undefined;
    const noteRows = notes ?? [];
    const layouts = new Map(canvas?.layouts.map(row => [row.key, row]));
    const desktopNoteIds = desktopId ? desktopNoteIdsForQuery : undefined;
    const latestByNote = want('notes') ? await latestExecutionsByNote(this.host.core, noteRows.map(note => note.key)) : new Map<string, RecordSnapshot<ExecutionMeta>>();
    const activeByNote = want('notes') ? await this.activeExecutionsByNote(noteRows.map(note => note.key)) : new Map<string, RecordSnapshot<ExecutionMeta>>();
    const rows = executions?.rows ?? [];
    // A notification's owner determines its desktop; reading never resolves its incident.
    const visibleNotifications = [];
    const notificationSessions = new Map<string, Awaited<ReturnType<QueryCapabilities['core']['getSession']>>>((sessions ?? []).map(row=>[row.key,row]));
    const notificationSchedules = new Map<string, RecordSnapshot<import('../core/types').ScheduleRecord> | undefined>((schedules ?? []).map(row=>[row.key,row]));
    const belongs = async (sessionId?: string, noteId?: string, scheduleId?: string) => {
      if (!desktopId) return true;
      if (noteId && !desktopNoteIdsForQuery.has(noteId)) return false;
      if (scheduleId) {
        if (!notificationSchedules.has(scheduleId)) {
          notificationSchedules.set(scheduleId, await this.host.core.readRecord<import('../core/types').ScheduleRecord>('schedules', scheduleId));
        }
        const schedule = notificationSchedules.get(scheduleId)?.value;
        if (schedule?.target.desktopId && schedule.target.desktopId !== desktopId) return false;
        if (schedule?.target.noteId && !desktopNoteIdsForQuery.has(schedule.target.noteId)) return false;
      }
      if (!sessionId) return true;
      if (!notificationSessions.has(sessionId)) notificationSessions.set(sessionId, await this.host.core.getSession(sessionId));
      const owner = notificationSessions.get(sessionId)?.value;
      return !(owner?.desktopId && owner.desktopId !== desktopId || owner?.noteId && !desktopNoteIdsForQuery.has(owner.noteId));
    };
    const projectNotification = notificationProjector(this.host.core, this.host.tasks, settings);
    for (const row of notifications ?? []) {
      const record = row.value;
      const notice = record ? await projectNotification(record) : undefined;
      if (!notice || !record) continue;
      const sessionId = notice.sessionId ?? record.notificationSessionId ?? record.sourceSessionId ?? (notice.target?.type === 'conversation' ? notice.target.id : undefined);
      const scheduleId = notice.scheduleId ?? (notice.target?.type === 'schedule' ? notice.target.id : undefined);
      if (!await belongs(sessionId, notice.noteId, scheduleId)) continue;
      visibleNotifications.push(notice);
    }
    const resolveOwner = notificationOwners(this.host.core,{sessions:notificationSessions,settings});
    const inputReceipts=homeEnabled ? await Promise.all(interactions.map(item=>this.host.core.readProjected('notifications',`input:${item.id}`,(value:Readonly<NotificationMetadata>)=>
      value.key===`input:${value.occurrenceId}` ? {occurrenceId:value.occurrenceId,target:value.target,notificationSessionId:value.notificationSessionId,sourceSessionId:value.sourceSessionId,sourceExecutionId:value.sourceExecutionId} : undefined))) : [];
    const inputOccurrences=new Map(inputReceipts.flatMap(row=>row?.value?[[row.key,row.value] as const]:[]));
    const nativeSources=new Map<string,ReturnType<typeof nativeInputExecution>>();
    const nativeSource=(sessionId:string,interactionId?:string)=>{
      const occurrence=interactionId ? inputOccurrences.get(`input:${interactionId}`) : undefined;
      // An existing occurrence without provenance cannot acquire the current
      // request merely because another conversation turn is now running.
      if(occurrence&&!occurrence.sourceExecutionId)return Promise.resolve(undefined);
      const sourceId=occurrence?.sourceExecutionId;
      const key=JSON.stringify([sessionId,sourceId]);
      if(!nativeSources.has(key))nativeSources.set(key,nativeInputExecution(this.host.core,sessionId,this.host.requestActivity,sourceId));
      return nativeSources.get(key)!;
    };
    const nativeAttention=new Map<string,Array<Awaited<ReturnType<typeof resolveOwner>>>>();
    const listedSessions=(sessions ?? []).filter(row=>(isListedSession(row.value) || row.key===options.currentSessionId) && (!desktopId || row.value.desktopId === desktopId || !!row.value.noteId && desktopNoteIdsForQuery.has(row.value.noteId)));
    const pageIds=new Set(page?.rows.map(row=>row.key));
    const sessionsNextCursor=excludeSessionCursor(page?.nextCursor,listedSessions.filter(row=>!pageIds.has(row.key)).map(row=>row.key));
    // Native interactions are the sole pending-question read model. Old
    // notices select identities/owners, never a second pending state.
    const nativePendingSessions=new Set(homeEnabled ? interactions.map(item=>item.sessionId) : []);
    const homeUnblocks = new Map<string, import('../session-notification-policy').SessionTaskUnblock[]>();
    const homeUnblockOwners=new Map<string,string>();
    if (want('sessions') && homeEnabled) {
      const candidates = (desktopNotes ?? await this.host.core.listNotes({includeArchived:true})).filter(note=>!note.value.archived);
      const sessionRows = new Map((sessions ?? []).map(row=>[row.key,row]));
      // One bad provider/note cannot hide other cards or take down the live
      // sessions resource. Bound independent note reads instead of serial I/O.
      for (let offset=0;offset<candidates.length;offset+=4) await Promise.all(candidates.slice(offset,offset+4).map(async note=>{
        if (!unblockFacts.has(note.key)) return;
        try {
          const facts = unblockFacts.get(note.key) ?? [];
          for (const fact of facts) {
            if (fact.sourceNoteId!==note.key) continue;
            // The snapshot already loaded these rows. Do not fetch each linked
            // worker again or follow a continuation outside this desktop's set.
            const worker = await currentNotificationSession({getSession:async id=>sessionRows.get(id)},fact.sessionId);
            if (!worker || desktopId && worker.desktopId !== desktopId) continue;
            const receipt=(await this.host.core.readProjected('notifications',`session-unblock:${note.key}:${fact.itemId}`,(value:Readonly<NotificationMetadata>)=>({
              kind:value.kind,occurrenceId:value.occurrenceId,sourceNoteId:value.sourceNoteId,sourceTaskId:value.sourceTaskId,
              target:value.target,sourceSessionId:value.sourceSessionId,notificationSessionId:value.notificationSessionId,
            })))?.value;
            const occurrence=receipt?.kind==='action'&&receipt.occurrenceId===fact.requestId&&receipt.sourceNoteId===note.key&&receipt.sourceTaskId===fact.itemId ? receipt : undefined;
            const owner = await resolveOwner(worker,{needsAttention:true,...(occurrence?{occurrence}:{})});
            if (owner.owner !== 'home'||!owner.sessionId) continue;
            homeUnblockOwners.set(worker.id,owner.sessionId);
            homeUnblocks.set(worker.id,[...(homeUnblocks.get(worker.id) ?? []), {...fact,sessionId:worker.id}]);
          }
          this.unblockFailures.delete(note.key);
        } catch (error) {
          const message=errorMessage(error);
          if(this.unblockFailures.get(note.key)!==message) this.host.logger?.warn(`Cannot read Todo unblock facts for ${note.key}: ${message}`);
          this.unblockFailures.set(note.key,message);
          if(this.unblockFailures.size>64)this.unblockFailures.delete(this.unblockFailures.keys().next().value!);
        }
      }));
    }
    const visibleInteractions = [];
    if (want('sessions')) for (const interaction of interactions) {
      if (await belongs(interaction.sessionId)) {
        const session = (await this.host.core.getSession(interaction.sessionId))?.value;
        const execution=homeEnabled ? await nativeSource(interaction.sessionId,interaction.id) : undefined;
        const occurrence=inputOccurrences.get(`input:${interaction.id}`);
        const owner = session ? await resolveOwner(session, {needsAttention: true,execution,occurrence}) : undefined;
        if(owner&&homeEnabled)nativeAttention.set(interaction.sessionId,[...(nativeAttention.get(interaction.sessionId)??[]),owner]);
        visibleInteractions.push({...interactionView(interaction), ...(owner?.enabled ? {notificationOwner:owner.owner,notificationSessionId:owner.sessionId} : {})});
      }
    }
    const selectedRuns = new Map<string, RecordSnapshot<ExecutionMeta>>();
    for (const row of latestByNote.values()) selectedRuns.set(row.key, row);
    for (const row of activeByNote.values()) selectedRuns.set(row.key, row);
    for (const row of rows) selectedRuns.set(row.key, row);
    const homeInputsBySession = want('sessions') && homeEnabled
      ? await this.host.sessionInputs?.homeAttention(new Set(listedSessions.map(row => row.key))) : undefined;
    return clean({
      desktopId,
      ...(want('skillConnections') ? { skillConnections: await Promise.all((await this.host.skillConnections.list(desktopId)).filter(relation => !relation.archived).map(async relation => {
          const activity = await this.host.skillActivity.list(relation.id, 1);
          const subscribedNodeIds = [...new Set(relation.subscriptions.filter(sub => sub.events.length > 0 && relation.nodeIds.includes(sub.noteId)).map(sub => sub.noteId))];
          const activeSourceNodeIds = activity.activeSourceNodeIds?.filter(id => relation.nodeIds.includes(id));
          const activeTargetNodeIds = activity.activeTargetNodeIds?.filter(id => relation.nodeIds.includes(id));
          return { id: relation.id, name: relation.name, goal: relation.goal, nodeIds: relation.nodeIds, subscribedNodeIds,
            ...(activeSourceNodeIds?.length ? { activeSourceNodeIds } : {}),
            ...(activeTargetNodeIds?.length ? { activeTargetNodeIds } : {}),
            ...(activity.activeFlow !== undefined ? { activeFlow: activity.activeFlow } : {}),
            enabled: relation.enabled, archived: relation.archived, revision: relation.revision, status: activity.status,
            ...(activity.latestTitle ? { latestTitle: activity.latestTitle } : {}) };
        })) } : {}),
      ...(!sections ? { workspace: { name: '我的工作台', subtitle: this.host.workspaceRoot } } : {}),
      ...(want('notes') ? { notes: await Promise.all(noteRows.map(note => projectNoteView(this.host.core, this.host.previews(), note, latestByNote.get(note.key) ?? null, { layout: layouts.get(note.key) ?? null, activeRun: activeByNote.get(note.key) ?? null, projectRun: run => this.runView(run) }))) } : {}),
      ...(want('groups') ? { groups: (canvas?.groups ?? []).map(row => ({ id: row.key, name: row.value.name, ...row.value.bounds })) } : {}),
      ...(want('sessions') ? { sessions: await Promise.all(listedSessions.map(async row => {
        const nativePending = homeEnabled && nativePendingSessions.has(row.key);
        const carriers=nativeAttention.get(row.key);
        const carrier=carriers?.find(item=>item.owner==='home') ?? carriers?.[0];
        // Native precedence elects a worker carrier. Mixed owners keep the Home
        // link active, but the direct-human carrier must stay in its worker.
        const mixedNativeOwners=carriers?.some(item=>item.owner==='home') && carriers.some(item=>item.owner!=='home');
        const attention=carrier ?? (nativePending ? await resolveOwner(row.value,{needsAttention:true,execution:await nativeSource(row.key)}) : undefined);
        const ownership = await notificationSessionFields(this.host.core, row.value, resolveOwner,attention);
        const nativeHome=attention?.owner==='home';
        const inputs=homeInputsBySession?.get(row.key) ?? [];
        const homeInputs=inputs.filter(input=>input.homeAttentionSessionId&&(input.status==='pending'||input.continuationPending));
        const homeAttentionSessionId=homeInputs[0]?.homeAttentionSessionId ?? ownership.homeAttentionSessionId ?? homeUnblockOwners.get(row.key);
        const pending=nativePending&&nativeHome||!!homeUnblocks.get(row.key)?.length||homeInputs.length>0;
        return {...this.sessionView(row.value, interactions), ...ownership, ...(homeAttentionSessionId?{homeAttentionSessionId}:{}), ...(homeUnblocks.has(row.key) ? {homeUnblocks:homeUnblocks.get(row.key)} : {}), ...(homeAttentionSessionId ? {homeAttentionPending:pending, homeAttentionNativePending:nativePending&&nativeHome&&!mixedNativeOwners,homeAttentionNativeLinkOnly:!!nativePending&&nativeHome&&!!mixedNativeOwners} : {})};
      })), ...(sessionsNextCursor ? {sessionsNextCursor} : {}), ...(page?.removed?.length ? {sessionsRemoved:page.removed} : {}) } : {}),
      ...(want('schedules') ? { schedules: await Promise.all((schedules ?? []).filter(row => !isInternalSchedule(row.value)).map(async row => {
        const noteId = row.value.target.noteId;
        const note = noteId ? (noteRows.find(n => n.key === noteId) ?? await this.host.core.getNote(noteId)) : undefined;
        return scheduleView(row.value, { notePaused: Boolean(note?.value.followingPaused) });
      })) } : {}),
      ...(want('triggers') ? { triggers: await projectNoteTriggers(this.host.core, (desktopNotes ?? await this.host.core.listNotes({ includeArchived: true })).map(row => row.value), this.host.jobCancellation()) } : {}),
      ...(want('notifications') ? { notifications: visibleNotifications } : {}),
      ...(want('runs') ? { runs: [...selectedRuns.values()].filter(row => !desktopNoteIds || (row.value.noteId && desktopNoteIds.has(row.value.noteId))).map(row => this.runView(row.value)) } : {}),
      serverTime: iso(Date.now()),
      ...(want('sessions') ? { interactions: visibleInteractions } : {}),
    });
  }
  sessionView(session: SessionRef, interactions: ReturnType<QueryCapabilities['interactions']> = this.host.interactions()): import("../protocol").SessionSummary {
    return clean({ modelSwitch: session.modelSwitch, conversationId: session.conversationId, continuedFromSessionId: session.continuedFromSessionId, continuedToSessionId: session.continuedToSessionId, desktopId: session.desktopId, paletteId: session.paletteId, skillConnectionId: session.skillConnectionId, desktopConversation: Boolean(session.desktopId && session.scope !== 'workspace' && !session.noteId && !sessionParentId(session) && !session.delegationId && !session.skillConnectionId && !session.openContext?.connectionId && !session.purpose && session.contextMode !== 'task'), canvasPosition: session.canvasPosition, seenReplyAt: session.seenReplyAt, lastReplyAt: session.lastReplyAt, lastReplyRequestId: session.lastReplyRequestId, lastRequestId: session.lastRequestId, preview: session.lastReplyPreview ? briefReply(session.lastReplyPreview) : undefined, hasMessages: session.hasMessages, id: session.id, parentId: sessionParentId(session), mode: session.mode === 'continuable' || session.mode === 'one-shot' ? session.mode : undefined, title: session.title, previousTitles: session.previousTitles, noteId: session.noteId, updatedAt: iso(session.updatedAt), status: sessionCurrentStatus({pendingInteraction: interactions.some(item => item.sessionId === session.id), questionReady: this.host.questionProjectionReady?.(session.id), running: this.host.isRunning(session.id), queued: this.host.hasQueuedInput?.(session.id), lastTurnStatus: session.lastTurnStatus}) });
  }
}
