import { CloudControlError } from './cloud-control';

/** Host ingress only. Authors never receive this gate or a way to override it. */
export class CloudAdmission {
  private closed=false;
  private owners=0;
  get gated() { return this.closed; }
  get active() { return this.owners; }
  close() { this.closed=true; }
  resume() { this.closed=false; }
  acquire() {
    if(this.closed)throw new CloudControlError(503,'Workspace is preparing to sleep');
    this.owners++;let released=false;
    return ()=>{if(!released){released=true;this.owners--;}};
  }
  async run<T>(operation:()=>Promise<T>):Promise<T> {const release=this.acquire();try{return await operation();}finally{release();}}
}
export interface CloudProducer {
  /** Must synchronously stop admission before its first await. */
  pause():void|Promise<void>;
  inspect():Promise<{idle:boolean;nextWakeAt?:number|null}>;
  resume():void|Promise<void>;
}
export function combineCloudProducers(producers:readonly CloudProducer[]):CloudProducer {
  return {
    pause:async()=>{await Promise.all(producers.map(producer=>producer.pause()));},
    inspect:async()=>{
      let idle=true,nextWakeAt:number|null=null;
      for(const producer of producers){
        const state=await producer.inspect();
        if(!state.idle)idle=false;
        if(state.nextWakeAt!==undefined&&state.nextWakeAt!==null){
          if(!Number.isSafeInteger(state.nextWakeAt)||state.nextWakeAt<0)throw Error('Producer returned an invalid wake time');
          nextWakeAt=Math.min(nextWakeAt??Infinity,state.nextWakeAt);
        }
      }
      return {idle,nextWakeAt};
    },
    resume:async()=>{for(const producer of producers)await producer.resume();},
  };
}
/** Every producer needs an audited reversible pause or an external durable owner.
 * Missing proof is a visible blocker, never implicit permission to lose work. */
export class CloudQuiescence {
  private readonly producers=new Map<string,CloudProducer|undefined>();
  private paused=false;
  constructor(readonly admission:CloudAdmission) {}
  register(name:string,producer?:CloudProducer) {
    if(this.paused||this.producers.has(name))throw Error('Cloud producer registration is closed or duplicate');
    this.producers.set(name,producer);
  }
  async prepare() {
    const unreviewed=[...this.producers].filter(([,producer])=>!producer).map(([name])=>name);
    // Known permanent blockers need neither a database scan nor a brief outage
    // every poll. The successful path still closes admission synchronously.
    if(unreviewed.length)return {ready:false,nextWakeAt:null,blockers:unreviewed};
    this.admission.close();this.paused=true;
    // All pause calls are made before awaiting any one producer.
    await Promise.all([...this.producers.values()].map(producer=>producer?.pause()));
    const blockers:string[]=[];let nextWakeAt:number|null=null;
    for(const [name,producer] of this.producers) {
      if(!producer){blockers.push(name);continue;}
      const state=await producer.inspect();if(!state.idle)blockers.push(name);
      if(state.nextWakeAt!==undefined&&state.nextWakeAt!==null){
        if(!Number.isSafeInteger(state.nextWakeAt)||state.nextWakeAt<0)throw Error('Producer returned an invalid wake time');
        nextWakeAt=Math.min(nextWakeAt??Infinity,state.nextWakeAt);
      }
    }
    if(this.admission.active)blockers.push('accepted-host-requests');
    return {ready:blockers.length===0,nextWakeAt,blockers};
  }
  async resume() {
    if(!this.paused)return;
    this.admission.resume();
    try {for(const producer of this.producers.values())await producer?.resume();this.paused=false;}
    catch(error){this.admission.close();throw error;}
  }
}
