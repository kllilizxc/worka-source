import type { CoreStore } from './core/store';
import type { ExecutionMeta } from './core/execution-store';
import type { DesktopRecord, ExecutionRef, SessionRef, NotificationInput, NotificationMetadata } from './core/types';
import { readHomeSettings } from './home-settings';

export type NotificationOwner = 'self' | 'home' | 'none';
export interface NotificationOwnership { owner: NotificationOwner; sessionId?: string; homeSessionId?: string; desktopId?: string; enabled: boolean }
type Core = Pick<CoreStore, 'readRecord' | 'getSession' | 'getNote' | 'getExecutionMeta'>;
export type NotificationExecution = Pick<ExecutionRef, 'id' | 'sessionId' | 'humanInput' | 'sessionMessage' | 'prerequisiteParent' | 'replyOrigin'>;
export interface NotificationOwnerOptions {
  needsAttention?: boolean;
  execution?: NotificationExecution;
  /** Host-matched existing occurrence; never supplied by an agent or interpreted as an execution ID. */
  occurrence?: Readonly<Pick<NotificationMetadata,'target'|'notificationSessionId'|'sourceSessionId'>>;
}

/** A read-scoped resolver shares metadata reads; no transcripts or independent ownership store. */
export function notificationOwners(core: Core, configuration: {sessions?:ReadonlyMap<string,Awaited<ReturnType<Core['getSession']>>>; settings?: ReturnType<typeof readHomeSettings>} = {}) {
  const settings = configuration.settings ?? readHomeSettings(core);
  const sessions = new Map<string, ReturnType<Core['getSession']>>();
  const executions = new Map<string, ReturnType<Core['getExecutionMeta']>>();
  let activeExecutionReads = 0;
  const executionWaiters: Array<() => void> = [];
  const loadExecution = async (id: string) => {
    if (activeExecutionReads >= 8) await new Promise<void>(resolve => executionWaiters.push(resolve));
    activeExecutionReads++;
    try { return await core.getExecutionMeta(id); }
    finally {
      activeExecutionReads--;
      executionWaiters.shift()?.();
    }
  };
  const readSession = (id: string) => {
    if (!sessions.has(id)) sessions.set(id, configuration.sessions?.has(id) ? Promise.resolve(configuration.sessions.get(id)) : core.getSession(id));
    return sessions.get(id)!;
  };
  const readExecution = (id: string) => {
    if (!executions.has(id)) executions.set(id, loadExecution(id));
    return executions.get(id)!;
  };
  async function desktopOf(session: SessionRef) {
    return session.desktopId ?? (session.noteId ? (await core.getNote(session.noteId))?.value.desktopId : undefined);
  }
  /** Only reciprocal, same-desktop continuation receipts establish one conversation. */
  async function family(session: SessionRef) {
    const ids = new Set([session.id]), queue = [session];
    while (queue.length) {
      const from = queue.shift()!;
      for (const [direction, id] of [['before', from.continuedFromSessionId], ['after', from.continuedToSessionId]] as const) {
        if (!id || ids.has(id)) continue;
        if (ids.size >= 128) throw new Error('Conversation continuation chain is too long');
        const next = (await readSession(id))?.value;
        if (!next || (direction === 'before' ? next.continuedToSessionId : next.continuedFromSessionId) !== from.id
          || await desktopOf(next) !== await desktopOf(session) || next.scope !== session.scope) continue;
        ids.add(id); queue.push(next);
      }
    }
    return ids;
  }
  return async function notificationOwner(session: SessionRef, options: NotificationOwnerOptions = {}): Promise<NotificationOwnership> {
    if (!(await settings).enabled) return {owner: 'self', sessionId: session.id, enabled: false};
    if (options.needsAttention && !options.execution) session = await currentNotificationSession({getSession:readSession},session.id) ?? session;
    const desktopId = await desktopOf(session);
    const occurrence = options.needsAttention ? options.occurrence : undefined;
    const target = occurrence?.target as {type?:unknown;id?:unknown} | undefined;
    const members = occurrence ? await family(session) : undefined;
    const validOccurrence = target?.type === 'conversation' && typeof target.id === 'string'
      && (!occurrence?.sourceSessionId || members?.has(occurrence.sourceSessionId));
    const selfOccurrence = validOccurrence && !occurrence?.notificationSessionId && members?.has(target.id as string);
    const desktop = desktopId ? (await core.readRecord<DesktopRecord>('desktops', desktopId))?.value : undefined;
    const home = desktop?.homeSessionId ? (await readSession(desktop.homeSessionId))?.value : undefined;
    if (!home || home.archived || home.scope || home.noteId || home.nativeCreationPending === true || await desktopOf(home) !== desktopId)
      return {owner:'self',sessionId:session.id,...(desktopId ? {desktopId} : {}),enabled:true};
    const homeIds = await family(home);
    const self = {owner: 'self' as const, sessionId: session.id, homeSessionId: home.id, enabled: true};
    const quiet = {owner: 'none' as const, homeSessionId: home.id, enabled: true};
    const attention = options.needsAttention ? {owner: 'home' as const, sessionId: home.id, homeSessionId: home.id, enabled: true} : quiet;
    if (selfOccurrence) return self;
    if (validOccurrence && occurrence?.notificationSessionId === target?.id && homeIds.has(target.id as string)) return attention;
    // A committed reply has an exact source. A pending question or business
    // task does not inherit whichever request happened to arrive last.
    const requestId = options.needsAttention ? undefined : session.lastReplyRequestId;
    const execution = options.execution ?? (requestId ? (await readExecution(requestId))?.value : undefined);
    // Successors inherit context, not a second unread occurrence for their predecessor's reply.
    if (!options.execution && !options.needsAttention && execution?.sessionId && execution.sessionId !== session.id) return quiet;
    /** Return every session record in a reciprocal same-desktop continuation chain. */
    const familyMembers = async (target: SessionRef) => {
      const ids = await family(target);
      const rows = await Promise.all([...ids].map(id => readSession(id)));
      return rows.flatMap(row => row ? [row.value] : []);
    };
    if (homeIds.has(session.id) || session.setupConnection) return self;
    if (!execution) {
      if (session.homeOwned || (await familyMembers(session)).some(member => member.homeOwned === true)) return attention;
      return self;
    }
    let current: NotificationExecution = execution;
    const visited = new Set<string>();
    for (let depth = 0; depth < 128; depth++) {
      if (visited.has(current.id)) return attention;
      visited.add(current.id);
      if (current.humanInput === true) return self;
      if (current.prerequisiteParent) {
        const source = current.prerequisiteParent;
        const receiving = current.sessionId ? (await readSession(current.sessionId))?.value : undefined;
        const parent = (await readExecution(source.requestId))?.value;
        const members = receiving ? await family(receiving) : undefined;
        if (!receiving || await desktopOf(receiving) !== desktopId || !parent?.sessionId
          || !members?.has(source.sessionId) || !members.has(parent.sessionId)) return attention;
        current = parent;
        continue;
      }
      const source = current.sessionMessage;
      if (!source) return current.replyOrigin === 'user' && current.humanInput === undefined ? self : attention;
      const from = (await readSession(source.sourceSessionId))?.value;
      if (!from || await desktopOf(from) !== desktopId) return attention;
      if (homeIds.has(from.id)) return attention;
      if (!source.sourceRequestId) return attention;
      const parent = (await readExecution(source.sourceRequestId))?.value;
      if (!parent?.sessionId || !(await family(from)).has(parent.sessionId)) return attention;
      current = parent;
    }
    return attention;
  };
}

export const notificationOwner = (core: Core, session: SessionRef, options?: NotificationOwnerOptions) => notificationOwners(core)(session, options);

/** Existing session/snapshot projections share the same owner decision. */
export async function notificationSessionFields(core: Core, session: SessionRef,
  resolve = notificationOwners(core), attention?:NotificationOwnership): Promise<{notificationOwner?:NotificationOwner;replyNotification?:boolean;homeAttentionSessionId?:string}> {
  const reply = await resolve(session);
  if (!reply.enabled) return {};
  return {notificationOwner: reply.owner,
    replyNotification: Boolean(reply.homeSessionId && reply.homeSessionId === session.id),
    ...(attention?.owner === 'home' ? {homeAttentionSessionId: attention.sessionId} : {}),
  };
}

export async function automaticNotification(core: Core & Pick<CoreStore,'getNotification'>, input: NotificationInput,
  source: {sessionId?:string;noteId?:string;desktopId?:string;execution?:NotificationExecution;needsAttention?:boolean} = {}) {
  // Off is the original upsert path, including same-occurrence content/status updates.
  if (!(await readHomeSettings(core)).enabled) return input;
  // An occurrence keeps its original destination and acknowledgement across
  // setting changes and Home successors.
  const previous = input.occurrenceId ? await core.getNotification(input.key) : undefined;
  if (previous && previous.value.occurrenceId === input.occurrenceId)
    return {...input,target:previous.value.target,...(previous.value.notificationSessionId ? {notificationSessionId:previous.value.notificationSessionId} : {}),
      ...(previous.value.sourceSessionId ? {sourceSessionId:previous.value.sourceSessionId} : {})};
  const execution = source.execution ?? (input.sourceExecutionId ? (await core.getExecutionMeta(input.sourceExecutionId))?.value : undefined);
  // Business facts without execution provenance retain their own destination.
  if (!execution) return input;
  const target = input.target as {type?:unknown;id?:unknown} | undefined;
  const sessionId = source.sessionId ?? input.sourceSessionId ?? (target?.type === 'conversation' && typeof target.id === 'string' ? target.id : undefined);
  const noteId = source.noteId ?? input.sourceNoteId;
  const session = sessionId ? (await core.getSession(sessionId))?.value : undefined;
  const desktopId = source.desktopId ?? session?.desktopId ?? (noteId ? (await core.getNote(noteId))?.value.desktopId : undefined);
  if (!session && !desktopId) return input;
  const owner = await notificationOwners(core)(session ?? {id:'',desktopId,updatedAt:0},
    {needsAttention:source.needsAttention ?? input.kind === 'action',execution});
  if (!owner.enabled) return input;
  if (owner.owner === 'none') return;
  if (owner.owner === 'home') {
    if (!owner.sessionId) return input;
    return {...input,notificationSessionId:owner.sessionId, ...(sessionId ? {sourceSessionId:sessionId} : {}),target:{type:'conversation',id:owner.sessionId}};
  }
  return input;
}

/** Read-only successor addressing for source-owned cards and pending prerequisites. */
export async function currentNotificationSession(core: Pick<CoreStore,'getSession'>, id: string): Promise<SessionRef | undefined> {
  let current = (await core.getSession(id))?.value;
  const seen = new Set<string>();
  while (current?.continuedToSessionId) {
    if (seen.has(current.id) || seen.size >= 128) throw new Error('Conversation continuation chain is invalid');
    seen.add(current.id);
    const next = (await core.getSession(current.continuedToSessionId))?.value;
    if (!next || next.continuedFromSessionId !== current.id || next.desktopId !== current.desktopId
      || next.scope !== current.scope) break;
    current = next;
  }
  return current;
}


/** Metadata-only source selection shared by native notices and their card projection. */
export async function nativeInputExecution(core: Pick<CoreStore,'queryExecutionMeta'|'getExecutionMeta'|'getSession'>, sessionId:string,
  requestActivity?: (sessionId:string,requestId:string,afterSeq?:number)=>string|undefined, sourceRequestId?:string):Promise<ExecutionMeta|undefined> {
  const sourceFor=async(requestId:string)=>{
    const source=(await core.getExecutionMeta(requestId))?.value;
    const target=await currentNotificationSession(core,sessionId);
    const actual=source?.sessionId ? await currentNotificationSession(core,source.sessionId) : undefined;
    return source?.kind==='agent'&&target&&target.id===actual?.id ? source : undefined;
  };
  if(sourceRequestId)return sourceFor(sourceRequestId);
  if(!requestActivity)return;
  let cursor: string | undefined;
  do {
    const page=await core.queryExecutionMeta({sessionId,kind:'agent',activeOnly:true,limit:100,...(cursor?{cursor}:{})});
    const active=page.rows.find(row=>row.value.kind==='agent'&&requestActivity(sessionId,row.key,row.value.nativeRecoveryAfterSeq)==='running')?.value;
    if(active)return active;
    cursor=page.nextCursor;
  } while(cursor);
}
