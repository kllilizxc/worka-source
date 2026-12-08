import type {CoreStore} from './core/store';
import type {RecordResolver, RecordFollowUp} from './record-resolver';
import type {SkillNodeEvent} from './skill-events';
import type {SkillConnectionRecord} from './skill-connection-model';
import {activeExecutableContract} from './note-capabilities';
import type {Caller} from './application/contracts';
import {userOrigin} from './external-actions';
import {currentNotificationSession} from './notification-owner';

type Core = Pick<CoreStore, 'readRecord' | 'getNote' | 'getSession' | 'getExecution' | 'getExecutionMeta'>;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Route declared record work independently of Home's notification timing. */
export class RecordFollowUps {
  constructor(private readonly core: Core, private readonly records: Pick<RecordResolver, 'followUp' | 'sessionFollowUps'>) {}

  private async active(item: RecordFollowUp, connectionId: string): Promise<boolean> {
    if (item.paused || item.next.kind === 'done' || item.ownerConnectionId !== connectionId) return false;
    const [relation, desktop, note] = await Promise.all([
      this.core.readRecord<SkillConnectionRecord>('connections', connectionId),
      this.core.readRecord<{archived?:boolean}>('desktops', item.desktopId),
      this.core.getNote(item.noteId),
    ]);
    return !!relation && relation.value.enabled && !relation.value.archived && relation.value.desktopId === item.desktopId
      && !!desktop && !desktop.value.archived && !!note && !note.value.archived && !note.value.followingPaused;
  }

  /** A source payload nominates a record; only that record can establish its owner. */
  async target(event: SkillNodeEvent): Promise<string | null | undefined> {
    if (!event.objectId || !object(event.payload) || typeof event.payload.ownerConnectionId !== 'string'
      || !Number.isSafeInteger(event.payload.version)) return undefined;
    const note = (await this.core.getNote(event.noteId))?.value;
    if (!note || !activeExecutableContract(note)?.records?.some(source => source.followUp)) return undefined;
    if ((event.sourceFollowingRevision ?? 0) !== (note.followingRevision ?? 0)) return null;
    const item = await this.records.followUp({noteId:event.noteId,recordId:event.objectId});
    if (!item || item.version !== event.payload.version || item.ownerConnectionId !== event.payload.ownerConnectionId
      || !await this.active(item,item.ownerConnectionId)) return null;
    return item.ownerConnectionId;
  }

  async accepts(event: SkillNodeEvent, connectionId: string): Promise<boolean> {
    const target = await this.target(event);
    if (target !== undefined) return target === connectionId;
    if (!event.sessionSource) return true;
    const source = event.sessionSource;
    const references = [source,...source.others ?? []].flatMap(observer=>observer.records ?? []);
    if (references.length) {
      for (const reference of references) {
        const item = await this.records.followUp(reference);
        if (item?.sessionId === source.sessionId && await this.active(item,connectionId)) return true;
      }
      // An old worker's receipt cannot become an ordinary watch when its record
      // moves to another session, is removed, or stops being followed.
      return false;
    }
    const items = await this.records.sessionFollowUps(event.sessionSource.sessionId);
    // Ordinary session watches keep their existing behavior. A claimed item is
    // checked again immediately before admission, after any user stop/edit.
    if (!items.length) return true;
    for (const item of items) if (await this.active(item,connectionId)) return true;
    return false;
  }

  /** Capture only original addresses; live business facts are reread in native admission. */
  async sessionAdmission(sessionId: string, caller: Caller): Promise<(resolvedSessionId:string)=>Promise<void>> {
    if (caller.kind === 'user' && caller.replyOrigin !== 'background') return async()=>{};
    const userRequested = await userOrigin(this.core,caller);
    const sourceId = caller.sessionMessage?.sourceSessionId ?? caller.sessionId;
    const originalSource = sourceId ? await currentNotificationSession(this.core,sourceId) : undefined;
    const references = (await this.records.sessionFollowUps([sessionId,...(originalSource ? [originalSource.id] : [])]))
      .map(({noteId,recordId,sessionId:boundSessionId})=>({noteId,recordId,target:boundSessionId === sessionId}));
    return async resolvedSessionId => {
      const source = sourceId ? await currentNotificationSession(this.core,sourceId) : undefined;
      const current = await this.records.sessionFollowUps([resolvedSessionId,...(source ? [source.id] : [])]);
      const items = new Map(current.map(item=>[JSON.stringify([item.noteId,item.recordId]),item]));
      for (const reference of references) {
        const item = await this.records.followUp(reference);
        if (!item || item.sessionId !== (reference.target ? resolvedSessionId : source?.id))
          throw new Error('原事项已停止跟进或更换会话，不能继续自动派单');
        items.set(JSON.stringify([item.noteId,item.recordId]),item);
      }
      const connectionId = source?.skillConnectionId ?? caller.skillCause?.chain.at(-1);
      for (const item of items.values()) {
        if (!await this.active(item,item.ownerConnectionId)
          || !userRequested && connectionId !== item.ownerConnectionId && source?.id !== item.sessionId)
          throw new Error('原事项已暂停、完成或更换负责人/会话，请先重新核对原记录');
      }
    };
  }
}
