import {createHash, randomUUID} from 'node:crypto';
import type {CoreStore} from './core/store';
import type {SkillConnectionRegistry} from './skill-connection-model';
import type {SkillNodeEvent} from './skill-events';
import type {SkillConnectionInboxItem} from './skill-connection-inbox';
import {sessionParentId} from './service-helpers';
import {RevisionConflictError} from './core/store-errors';
import type {RecordAddress, RecordResolver} from './record-resolver';
import {CloudControlError} from './cloud-control';
import type {CloudProducer} from './cloud-quiescence';
class WatchChanged extends Error {}
class WatchScopeDenied extends Error {}

export interface NativeSessionEventFact {seq:number;time:number;type:string;data:{turn?:number;reason?:{kind:string};cancelledInputs?:number;requestId?:string;requestIds?:readonly string[]}}
export interface SessionEventSource {
  onSessionEvent(listener:(sessionId:string)=>void):()=>void;
  sessionEventFacts(sessionId:string,requestIds?:readonly string[],afterSeq?:number):Promise<readonly NativeSessionEventFact[]>;
}
interface Watch {connectionId:string;sessionId:string;generation:string;cursor:number;requestId?:string;terminalEventId?:string;records?:RecordAddress[]}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const watchKey=(connectionId:string,sessionId:string,requestId?:string)=>`session-watch:${digest(requestId===undefined?[connectionId,sessionId]:[connectionId,sessionId,requestId])}`;
const safeWakeAt=(ts:number)=>Math.max(0,Math.min(Math.trunc(ts),Number.MAX_SAFE_INTEGER-1));

/** A native-log cursor and event delivery adapter. It never owns execution or task state. */
export class SessionEventWatch {
  private stop?:()=>void;
  private queue:Promise<void>=Promise.resolve();
  private closed=false;
  private paused=false;
  private activeTasks=0;
  private readonly deferredSessions=new Set<string>();
  private readonly deferredRetires:SkillConnectionInboxItem[]=[];
  readonly quiescence:CloudProducer={
    pause:()=>this.pause(),
    inspect:()=>this.parkSnapshot(),
    resume:()=>this.resume(),
  };
  constructor(private readonly core:CoreStore,private readonly relations:Pick<SkillConnectionRegistry,'get'>,
    private readonly native:SessionEventSource,private readonly onError:(error:unknown)=>void=()=>{},
    private readonly records?:Pick<RecordResolver,'sessionFollowUps'>){}
  private async authorize(connectionId:string,sessionId:string){
    const relation=await this.relations.get(connectionId);
    const session=(await this.core.getSession(sessionId))?.value;
    if(relation.archived||!session||sessionParentId(session)||session.skillConnectionId||session.scope==='workspace')
      throw new WatchScopeDenied('Session watch is outside the current connection');
    if(session.noteId){
      const note=(await this.core.getNote(session.noteId))?.value;
      if(!note||note.archived||!note.codeVersion||note.desktopId!==relation.desktopId||(session.desktopId??note.desktopId)!==relation.desktopId
        ||!relation.nodes.some(node=>node.noteId===note.id&&!node.unavailable))throw new WatchScopeDenied('Session watch is outside the current connection');
      return {noteId:note.id};
    }
    const homeSessionId=relation.desktopId?(await this.core.readRecord<{homeSessionId?:string}>('desktops',relation.desktopId))?.value.homeSessionId:undefined;
    if(!relation.desktopId||session.desktopId!==relation.desktopId||homeSessionId===session.id)
      throw new WatchScopeDenied('Session watch is outside the current connection');
    return {noteId:`connection:${connectionId}`};
  }
  private enqueue(work:()=>Promise<void>){
    this.activeTasks++;
    const next=this.queue.then(work).finally(()=>{this.activeTasks--;});
    this.queue=next.catch(this.onError);
    return next;
  }
  pause():void{
    this.paused=true;
  }
  async parkSnapshot():Promise<{idle:boolean;nextWakeAt:number|null}>{
    if(this.activeTasks>0||this.deferredSessions.size>0||this.deferredRetires.length>0){
      return {idle:false,nextWakeAt:safeWakeAt(Date.now())};
    }
    const bySession=new Map<string,Watch[]>();
    for await(const row of this.core.scanRecords<Watch>('records',{prefix:'session-watch:'})){
      if(row.value.terminalEventId)continue;
      const list=bySession.get(row.value.sessionId)??[];
      list.push(row.value);
      bySession.set(row.value.sessionId,list);
    }
    for(const [sessionId,watches] of bySession){
      const afterSeq=watches.reduce((min,watch)=>Math.min(min,watch.cursor),Infinity);
      const requestIds=[...new Set(watches.flatMap(watch=>watch.requestId?[watch.requestId]:[]))];
      const facts=await this.native.sessionEventFacts(sessionId,requestIds,afterSeq);
      for(const watch of watches){
        const hasTerminal=facts.some(fact=>{
          if(fact.seq<=watch.cursor)return false;
          if(watch.requestId&&fact.data.requestId!==watch.requestId&&!fact.data.requestIds?.includes(watch.requestId))return false;
          const ended=fact.type==='turn/end'&&Boolean(fact.data.reason);
          const cancelled=fact.type==='agent/inbox/spliced'&&(fact.data.cancelledInputs??0)>0;
          return ended||cancelled;
        });
        if(!hasTerminal)continue;
        let authorized=true;
        try{await this.authorize(watch.connectionId,watch.sessionId);}
        catch(error){if(error instanceof WatchScopeDenied)authorized=false;else throw error;}
        if(!authorized)continue;
        if(this.paused)this.deferredSessions.add(sessionId);
        else if(!this.closed)void this.enqueue(()=>this.catchUpSession(sessionId)).catch(()=>{});
        return {idle:false,nextWakeAt:safeWakeAt(Date.now())};
      }
    }
    return {idle:true,nextWakeAt:null};
  }
  resume():void{
    if(!this.paused)return;
    this.paused=false;
    if(this.closed){
      this.deferredSessions.clear();
      this.deferredRetires.length=0;
      return;
    }
    const sessions=[...this.deferredSessions];
    this.deferredSessions.clear();
    const retires=this.deferredRetires.splice(0);
    for(const sessionId of sessions)void this.enqueue(()=>this.catchUpSession(sessionId)).catch(()=>{});
    for(const item of retires)void this.enqueue(()=>this.retire(item)).catch(()=>{});
  }
  async start(){
    if(this.stop)return;
    this.closed=false;
    // Listen first: events racing the initial catch-up enqueue behind it.
    const stopNative=this.native.onSessionEvent(sessionId=>{
      if(this.closed)return;
      if(this.paused){this.deferredSessions.add(sessionId);return;}
      void this.enqueue(()=>this.catchUpSession(sessionId)).catch(()=>{});
    });
    const stopDelivered=this.core.subscribe('records',event=>{
      if(this.closed)return;
      for(const change of event.changes){
        const item=change.current?.value as SkillConnectionInboxItem|undefined;
        if(change.key.startsWith('skill-inbox:')&&item?.status==='delivered'&&(item.name==='session.turnEnded'||item.name==='session.inputCancelled')){
          if(this.paused)this.deferredRetires.push(item);
          else void this.enqueue(()=>this.retire(item)).catch(()=>{});
        }
      }
    });
    this.stop=()=>{stopNative();stopDelivered();};
    await this.enqueue(async()=>{
      const caughtUp=new Set<string>();
      for await(const row of this.core.scanRecords<Watch>('records',{prefix:'session-watch:'})){
        if(row.value.terminalEventId){
          const inbox=await this.core.readRecord<SkillConnectionInboxItem>('records',`skill-inbox:${digest([row.value.connectionId,row.value.terminalEventId])}`);
          if(inbox)await this.retire(inbox.value).catch(this.onError);
        }else {
          const group=JSON.stringify([row.value.connectionId,row.value.sessionId]);
          if(!caughtUp.has(group)&&await this.catchUp(row.key).catch(error=>{this.onError(error);return false;}))caughtUp.add(group);
        }
      }
    });
  }
  async close(){this.closed=true;this.stop?.();this.stop=undefined;this.deferredSessions.clear();this.deferredRetires.length=0;await this.queue;}
  /** Establish the durable cursor before admitting a connection's member hand-off. */
  async watchMessage(sourceSessionId:string,sessionId:string,requestId:string){
    if(!requestId)throw Error('Automatic session observation requires an exact request identity');
    if(this.paused)throw new CloudControlError(503,'Workspace is preparing to sleep');
    const source=(await this.core.getSession(sourceSessionId))?.value;
    if(!source?.skillConnectionId)return;
    const relation=await this.relations.get(source.skillConnectionId);
    const session=(await this.core.getSession(sessionId))?.value;
    // Same-desk peer/desk messaging does not grant member-session observation.
    if(!session?.noteId||session.skillConnectionId||sessionParentId(session)||session.scope==='workspace'
      ||!relation.nodes.some(node=>node.noteId===session.noteId&&!node.unavailable))return;
    if(!(await this.core.getNote(session.noteId))?.value.codeVersion)return;
    const connectionId=source.skillConnectionId;
    const {generation}=await this.install(connectionId,sessionId,requestId);
    // Only the caller that has not dispatched may release this exact request.
    // Do not revoke manual watches, another generation, or an observed result.
    return ()=>this.enqueue(async()=>{
      const key=watchKey(connectionId,sessionId,requestId),row=await this.core.readRecord<Watch>('records',key);
      if(row?.value.generation===generation&&!row.value.terminalEventId)
        await this.core.deleteRecord('records',key,{expectedRevision:row.revision});
    });
  }
  async watch(connectionId:string,sessionId:string){
    const {generation:_generation,...result}=await this.install(connectionId,sessionId);
    return result;
  }
  private async install(connectionId:string,sessionId:string,requestId?:string){
    if(this.closed)throw Error('Session event delivery is closed');
    if(this.paused)throw new CloudControlError(503,'Workspace is preparing to sleep');
    let cursor=-1,generation='';
    await this.enqueue(async()=>{
      await this.authorize(connectionId,sessionId);
      const key=watchKey(connectionId,sessionId,requestId);
      let existing=await this.core.readRecord<Watch>('records',key);
      if(existing&&!requestId&&existing.value.terminalEventId){
        const inbox=await this.core.readRecord<SkillConnectionInboxItem>('records',`skill-inbox:${digest([connectionId,existing.value.terminalEventId])}`);
        if(inbox&&inbox.value.status!=='pending'){
          await this.core.deleteRecord('records',key,{expectedRevision:existing.revision});
          existing=undefined;
        }
      }
      if(!existing){
        const records=(await this.records?.sessionFollowUps(sessionId))?.map(({noteId,recordId})=>({noteId,recordId}));
        const events=await this.native.sessionEventFacts(sessionId);
        cursor=events.at(-1)?.seq??-1;
        const value:Watch={connectionId,sessionId,generation:randomUUID(),cursor,...(requestId?{requestId}:{}),...(records?.length?{records}:{})};
        generation=value.generation;
        try{await this.core.writeRecord('records',key,value,{expectedRevision:null});}
        catch(error){
          // Native admission has not been called. A lost local write reply must
          // not leave this rejected request observing indefinitely.
          if(requestId)try{
            const current=await this.core.readRecord<Watch>('records',key);
            if(current?.value.generation===value.generation)await this.core.deleteRecord('records',key,{expectedRevision:current.revision});
          }catch(cleanupError){this.onError(cleanupError);}
          throw error;
        }
      }else {cursor=existing.value.cursor;generation=existing.value.generation;}
      // A new automatic request cannot have entered native admission yet.
      // Its caller owns the returned exact-request cleanup until dispatch.
      if(!requestId||existing)await this.catchUp(key);
    });
    return {accepted:true as const,sessionId,cursor,generation};
  }
  async unwatch(connectionId:string,sessionId:string){
    if(this.paused)throw new CloudControlError(503,'Workspace is preparing to sleep');
    await this.enqueue(async()=>{await this.core.deleteRecord('records',watchKey(connectionId,sessionId));});
    return {accepted:true as const};
  }
  /** Recheck before native admission, including watches removed after publication. */
  async accepts(event:SkillNodeEvent,connectionId:string){
    if(!event.sessionSource)return true;
    const source=event.sessionSource;
    if(source.connectionId!==connectionId)return false;
    for(const observer of [source,...source.others??[]]) {
      const watch=await this.core.readRecord<Watch>('records',watchKey(connectionId,source.sessionId,observer.requestId));
      if(watch?.value.generation!==observer.generation||watch.value.terminalEventId!==event.id)continue;
      try{await this.authorize(connectionId,source.sessionId);return true;}catch(error){if(error instanceof WatchScopeDenied)return false;throw error;}
    }
    return false;
  }
  /** Retire every watch represented by this acknowledged native turn. */
  private async retire(inbox:SkillConnectionInboxItem){
    if(inbox.status!=='delivered'||!inbox.sessionId||!inbox.requestId||!inbox.messageId)return;
    const event=(await this.core.readRecord<SkillNodeEvent>('records',`skill-event:${inbox.eventId}`))?.value;
    const source=event?.sessionSource;
    if(!source||source.connectionId!==inbox.connectionId)return;
    for(const observer of [source,...source.others??[]]) {
      const key=watchKey(source.connectionId,source.sessionId,observer.requestId);
      const row=await this.core.readRecord<Watch>('records',key);
      if(row?.value.generation===observer.generation&&row.value.terminalEventId===inbox.eventId)
        await this.core.deleteRecord('records',key,{expectedRevision:row.revision});
    }
  }
  private async catchUpSession(sessionId:string){
    const caughtUp=new Set<string>();
    for await(const row of this.core.scanRecords<Watch>('records',{prefix:'session-watch:',filters:[{field:'sessionId',value:sessionId}]}))
      if(!row.value.terminalEventId&&!caughtUp.has(row.value.connectionId)&&await this.catchUp(row.key))caughtUp.add(row.value.connectionId);
  }
  private async catchUp(key:string){
    let failures=0;
    for(;;){
      try{return await this.catchUpOnce(key);}
      catch(error){
        if(error instanceof WatchChanged||error instanceof RevisionConflictError)continue;
        // Retry this native notification, never poll a task or resume execution.
        if(++failures>2)throw error;
        await new Promise(resolve=>setTimeout(resolve,failures*25));
      }
    }
  }
  private async catchUpOnce(key:string){
    const captured=await this.core.dependencies.capture(true,async()=>{
      const seed=await this.core.readRecord<Watch>('records',key);
      if(!seed||seed.value.terminalEventId)return;
      try {
        const {noteId}=await this.authorize(seed.value.connectionId,seed.value.sessionId);
        const rows: Array<import('./core/types').RecordSnapshot<Watch>>=[];
        for await(const row of this.core.scanRecords<Watch>('records',{prefix:'session-watch:',filters:[{field:'sessionId',value:seed.value.sessionId}]}))
          if(row.value.connectionId===seed.value.connectionId&&!row.value.terminalEventId)rows.push(row);
        return {rows,noteId,sessionId:seed.value.sessionId};
      } catch(error){if(error instanceof WatchScopeDenied)return;throw error;}
    });
    if(!captured.data)return false;
    const stamp={epoch:captured.reactive.epoch,dependencies:captured.reactive.dependencies??{}};
    const release=this.core.dependencies.retain(stamp);
    try {
      const {rows,noteId,sessionId}=captured.data;
      // A manual watch and any number of request watches may all observe the
      // same native turn. Project every cursor before committing one fact.
      const groups=new Map<string,{fact:NativeSessionEventFact;name:string;rows:typeof rows}>();
      const advances=new Map<string,{row:typeof rows[number];cursor:number;terminal?:string}>();
      const afterSeq=rows.length?rows.reduce((min,row)=>Math.min(min,row.value.cursor),Infinity):undefined;
      const facts=await this.native.sessionEventFacts(sessionId,rows.flatMap(row=>row.value.requestId?[row.value.requestId]:[]),afterSeq);
      for(const row of rows){
        const watch=row.value;
        const fresh=facts.filter(fact=>fact.seq>watch.cursor);
        if(!fresh.length)continue;
        advances.set(row.key,{row,cursor:fresh.at(-1)!.seq});
        for(const fact of fresh){
          if(watch.requestId&&fact.data.requestId!==watch.requestId&&!fact.data.requestIds?.includes(watch.requestId))continue;
          const ended=fact.type==='turn/end'&&fact.data.reason;
          const cancelled=fact.type==='agent/inbox/spliced'&&(fact.data.cancelledInputs??0)>0;
          if(!ended&&!cancelled)continue;
          const name=ended?'session.turnEnded':'session.inputCancelled';
          // Cancellation of distinct queued inputs is not one turn-end fact.
          const groupKey=JSON.stringify([name,fact.seq,...(!ended?[watch.requestId??'manual']:[])]);
          const group=groups.get(groupKey)??{fact,name,rows:[]};group.rows.push(row);groups.set(groupKey,group);
          break;
        }
      }
      const writes:import('./core/types').RecordCommitWrite[]=[];
      for(const {fact,name,rows:observers} of groups.values()){
        // Put a request observer first, preserving the existing single-request API.
        observers.sort((a,b)=>Number(!!b.value.requestId)-Number(!!a.value.requestId));
        const watch=observers[0]!.value, ended=name==='session.turnEnded';
        const id=digest([name,watch.connectionId,watch.sessionId,fact.seq,...(!ended?[watch.generation]:[])]);
        const inboxId=digest([watch.connectionId,id]);
        const requestIds=observers.flatMap(row=>row.value.requestId?[row.value.requestId]:[]);
        const event:SkillNodeEvent={schemaVersion:1,id,noteId,codeVersion:'native-session',name,key:`${watch.sessionId}:${fact.seq}`,
          payload:{...(ended?{sessionId:watch.sessionId,seq:fact.seq,turn:fact.data.turn??null,reason:fact.data.reason!.kind}
            :{sessionId:watch.sessionId,seq:fact.seq,reason:'cancelled',cancelledInputs:watch.requestId?1:fact.data.cancelledInputs!}),
            ...(requestIds.length===1?{requestId:requestIds[0]!}:requestIds.length?{requestIds}: {})},
          objectId:watch.sessionId,objectRevision:String(fact.seq),occurredAt:fact.time,routingComplete:true,targetConnectionId:watch.connectionId,
          sessionSource:{connectionId:watch.connectionId,sessionId:watch.sessionId,generation:watch.generation,...(watch.requestId?{requestId:watch.requestId}:{}),...(watch.records?{records:watch.records}:{}),
            ...(observers.length>1?{others:observers.slice(1).map(row=>({generation:row.value.generation,...(row.value.requestId?{requestId:row.value.requestId}:{}),...(row.value.records?{records:row.value.records}:{})}))}:{})}};
        const inbox:SkillConnectionInboxItem={schemaVersion:1,id:inboxId,connectionId:watch.connectionId,eventId:id,noteId,name,
          objectId:watch.sessionId,objectRevision:String(fact.seq),status:'pending',receivedAt:Date.now()};
        writes.push({table:'records',key:`skill-event:${id}`,value:event,expectedRevision:null},
          {table:'records',key:`skill-inbox:${inboxId}`,value:inbox,expectedRevision:null});
        for(const row of observers)advances.get(row.key)!.terminal=id;
      }
      for(const {row,cursor,terminal} of advances.values())writes.push({table:'records',key:row.key,value:{...row.value,cursor,...(terminal?{terminalEventId:terminal}:{})},expectedRevision:row.revision});
      if(!writes.length)return true;
      await this.core.commitRecords(writes,{scopes:[{table:'connections',prefix:''},{table:'sessions',prefix:''},{table:'notes',prefix:''},{table:'records',prefix:'session-watch:'}],
        verify:()=>{if(!this.core.dependencies.current(stamp))throw new WatchChanged('Session watch authority changed during delivery');}});
      return true;
    } finally {release();}
  }
}
