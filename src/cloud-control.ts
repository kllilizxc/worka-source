import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { SerialLanes } from './execution/serial-lanes';
import type { DurableTriggerEvent, NoteTriggerRuntime } from './runtime/triggers';
import type { CoreStore } from './core/store';

export interface CloudControlOptions {
  allocationId: string;
  token: string;
  receive(id: string, event: DurableTriggerEvent | null): Promise<void>;
  /** Close every producer's admission before inspecting/draining accepted work. */
  prepare(): Promise<{ready: boolean; nextWakeAt: number | null; blockers?: string[]}>;
  /** Reopen admission only after explicit control-plane rejection of parking. */
  resume(): Promise<void>;
}
export class CloudControlError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
/** Allocation-specific private protocol. A timed-out park never opens the gate. */
export class CloudControl {
  private readonly lane = new SerialLanes();
  private park?: {token: string; nextWakeAt: number | null};
  private preparing = false;
  constructor(private readonly options: CloudControlOptions) {
    if (!options.allocationId || !options.token) throw new Error('Cloud lifecycle credentials are required');
  }
  get gated() { return this.preparing || !!this.park; }
  async handle(authorization: string | undefined, body: unknown): Promise<unknown> {
    const expected=Buffer.from(`Bearer ${this.options.token}`), actual=Buffer.from(authorization ?? '');
    if(actual.length!==expected.length || !timingSafeEqual(actual,expected)) throw new CloudControlError(401,'Unauthorized');
    if(!body || typeof body!=='object' || Array.isArray(body)) throw new CloudControlError(400,'Invalid control request');
    const request=body as {allocationId?:unknown;method?:unknown;input?:unknown};
    if(request.allocationId!==this.options.allocationId) throw new CloudControlError(409,'Allocation changed');
    if(!request.input || typeof request.input!=='object' || Array.isArray(request.input)) throw new CloudControlError(400,'Invalid control input');
    const input=request.input as Record<string,unknown>;
    return this.lane.run('control',async()=>{
      switch(request.method) {
        case 'receive': {
          if(this.gated) throw new CloudControlError(409,'Host is preparing to park');
          if(typeof input.id!=='string' || !input.id || input.id.length>256 || !('event' in input)) throw new CloudControlError(400,'Invalid inbox record');
          // The durable receiver validates event shape and source authority.
          await this.options.receive(input.id,input.event as DurableTriggerEvent|null);
          return {accepted:true,id:input.id};
        }
        case 'prepareIdle': {
          if(this.park) return {ready:true,...this.park};
          this.preparing=true;
          // If inspection throws, stay closed until explicit resume. Failure is
          // not evidence that a remotely accepted park has been cancelled.
          const result=await this.options.prepare();
          if(!result.ready) {
            await this.options.resume();this.preparing=false;
            return result;
          }
          this.park={token:randomUUID(),nextWakeAt:result.nextWakeAt};
          this.preparing=false;
          return {ready:true,...this.park};
        }
        case 'resume': {
          if(this.park && input.token!==this.park.token) throw new CloudControlError(409,'Idle token changed');
          await this.options.resume();this.park=undefined;this.preparing=false;
          return {resumed:true};
        }
        default: throw new CloudControlError(400,'Unknown lifecycle method');
      }
    });
  }
}

/** Inbox receipt and triggered invocations become durable in one SQLite commit. */
export function durableCloudReceiver(core: CoreStore, invocations: NoteTriggerRuntime) {
  const lane=new SerialLanes();
  return (id: string,event: DurableTriggerEvent|null) => lane.run('receive',async()=>{
    if(event!==null && (!event || typeof event!=='object' || typeof event.id!=='string' || !event.id ||
      typeof event.name!=='string' || !event.name || !event.source || !(Object.keys(event.source).length===1 && ('noteId' in event.source && typeof event.source.noteId==='string' && event.source.noteId.length>0 || 'resource' in event.source && event.source.resource && typeof event.source.resource.name==='string' && event.source.resource.name.length>0)) || !('payload' in event)))
      throw new CloudControlError(400,'Invalid durable event');
    const payload=JSON.stringify(event);
    if(Buffer.byteLength(payload)>128*1024) throw new CloudControlError(413,'Event exceeds inbox budget');
    const key='__worka:cloud-inbox:'+createHash('sha256').update(id).digest('hex');
    const fingerprint=createHash('sha256').update(payload).digest('hex');
    const previous=await core.readRecord<{fingerprint:string}>('records',key);
    if(previous) {
      if(previous.value.fingerprint!==fingerprint) throw new CloudControlError(409,'Inbox identity reused');
      return;
    }
    const effects=event===null ? {writes:[],checks:[]} : await invocations.stageEffects({events:[event]});
    await core.commitRecords([...effects.writes,{table:'records',key,expectedRevision:null,value:{fingerprint}}],{checks:effects.checks});
  });
}
