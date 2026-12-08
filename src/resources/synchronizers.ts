import {pollingDelay,type RetryPolicy} from './polling';
import {observableRecord} from './signal';
import {AsyncResource} from 'node:async_hooks';
import {ResourceLifetime} from './lifetime';
import type {ResourceRegistry} from './registry';

/** Trusted adapters ingest external facts; unlike a resource query, this phase may commit changed records. */
export interface SynchronizerDefinition extends RetryPolicy {
  version: string;
  /** Read-only enablement follows storage dependencies, including note pause/archive state. */
  active(): Promise<boolean>;
  run(signal: AbortSignal): Promise<void>;
  intervalMs: number | ((now: number) => number);
}

/** One host task per registered source, independent of browser consumers. */
export class Synchronizers {
  private entries=new Map<string,{refresh():Promise<void>;close():Promise<void>}>();
  private readonly context=new AsyncResource('worka-external-synchronizers');
  private readonly lifetime=new ResourceLifetime('External synchronizers',()=>{});
  private readonly retiring=new Set<Promise<void>>();
  constructor(private readonly resources:ResourceRegistry,private readonly workspace:string){}
  register(name:string,definition:SynchronizerDefinition) {
    this.resources.dependencies.assertWritable();
    if(this.lifetime.revoked||this.entries.has(name))throw new Error(`Synchronizer already registered or closed: ${name}`);
    if(typeof definition.intervalMs !== 'function' && (!Number.isFinite(definition.intervalMs)||definition.intervalMs<100))throw new Error('Invalid synchronizer interval');
    const lifetime=new ResourceLifetime(`Synchronizer ${name}`,()=>{});
    const status=observableRecord(this.resources.dependencies,`synchronizer:${name}`,{enabled:false,error:null as string|null,nextRunAt:null as number|null});
    // Reading the observable status never evaluates enablement or starts ingestion.
    const readStatus=async()=>({...status});
    const removeStatus=this.resources.register(`synchronizer.${name}.status`,{version:definition.version,load:readStatus,query:{load:readStatus}});
    let enabled=false,failures=0;let failure:unknown;
    let timer:ReturnType<typeof setTimeout>|undefined,controller:AbortController|undefined,task:Promise<void>|undefined;
    const schedule=()=>{
      clearTimeout(timer);timer=undefined;
      if(lifetime.revoked||!enabled||task)return;
      let delay:number;
      try{const interval=typeof definition.intervalMs==='function'?definition.intervalMs(Date.now()):definition.intervalMs;delay=pollingDelay(interval,failures,failure,definition);}
      catch(error){status.error=error instanceof Error?error.message:String(error);return;}
      status.nextRunAt=Date.now()+delay;
      timer=setTimeout(()=>{timer=undefined;void run().catch(()=>{});},delay);timer.unref?.();
    };
    const run=():Promise<void>=>{
      if(task)return task;
      if(lifetime.revoked||!enabled)return Promise.resolve();
      clearTimeout(timer);timer=undefined;status.nextRunAt=null;
      const current=controller=new AbortController();
      // No query/caller capture is inherited by durable ingestion through an upstream callback.
      task=lifetime.track(this.context.runInAsyncScope(()=>Promise.resolve().then(()=>{
        current.signal.throwIfAborted();
        return definition.run(current.signal);
      }))
        .then(()=>{if(!lifetime.revoked){failures=0;failure=undefined;status.error=null;}},error=>{
          if(!current.signal.aborted){failures++;failure=error;status.error=error instanceof Error?error.message:String(error);}
          throw error;
        })
        .finally(()=>{task=undefined;if(controller===current)controller=undefined;schedule();}));
      return task;
    };
    const resourceName=`synchronizer.${name}.active`;
    let removeResource:(()=>Promise<void>)|undefined,release:(()=>void)|undefined;
    let closing:Promise<void>|undefined;
    const close=()=>{
      if(closing)return closing;
      if(lifetime.revoked)return lifetime.close(()=>{});
      closing=lifetime.close(()=>{
        enabled=false;clearTimeout(timer);timer=undefined;
        // Remove this generation synchronously so its eventual completion cannot
        // delete a replacement registered under the same name.
        if(this.entries.get(name)===entry)this.entries.delete(name);
        lifetime.cleanup(()=>controller?.abort(new Error('External synchronizer closed')));
        if(release)lifetime.cleanup(release);
        if(removeResource)lifetime.cleanup(removeResource);
        lifetime.cleanup(removeStatus);
      });
      const retirement=closing;
      this.retiring.add(retirement);
      this.lifetime.track(retirement);
      void retirement.then(()=>this.retiring.delete(retirement),()=>this.retiring.delete(retirement));
      // A host shutdown may have reentered through the abort callback before
      // this retired source could be added to its pending snapshot.
      if(this.lifetime.revoked)this.lifetime.cleanup(()=>retirement);
      return closing;
    };
    const activeRequest={name:resourceName,input:{}};
    const scope={workspace:this.workspace,access:'host:synchronizer'};
    let evaluating=0;
    const applyActive=(snapshot:{error?:string;stale?:boolean;data?:unknown})=>{
      if(lifetime.revoked)return;
      const next=!snapshot.error&&!snapshot.stale&&snapshot.data===true;
      if(snapshot.error)status.error=snapshot.error;
      if(next===enabled)return;
      enabled=next;status.enabled=next;
      if(enabled){if(!task)void run().catch(()=>{});}
      else {clearTimeout(timer);timer=undefined;status.nextRunAt=null;controller?.abort(new Error('External synchronization paused'));}
    };
    const entry={refresh:():Promise<void>=>{
      if(lifetime.revoked)return Promise.reject(new Error(`Synchronizer closed: ${name}`));
      return lifetime.track(this.resources.read(activeRequest,scope,undefined,evaluating===0).then(snapshot=>{
        if(lifetime.revoked)throw new Error(`Synchronizer closed: ${name}`);
        applyActive(snapshot);
        return run();
      }));
    },close};
    try {
      removeResource=this.resources.register(resourceName,{version:definition.version,load:async()=>{
        evaluating++;
        try{return await definition.active();}finally{evaluating--;}
      }});
      release=this.resources.subscribe(activeRequest,scope,applyActive);
    } catch(error){this.lifetime.cleanup(close);throw error;}
    this.entries.set(name,entry);return close;
  }
  refresh(name:string){
    this.resources.dependencies.assertWritable();
    if(this.lifetime.revoked)throw new Error('External synchronizers are closed');
    const entry=this.entries.get(name);if(!entry)throw new Error(`Unknown synchronizer: ${name}`);return entry.refresh();
  }
  close():Promise<void>{
    return this.lifetime.close(()=>{
      // Previously retired work is still owned, but settled removal failures
      // have already been delivered to that removal's caller.
      for(const retirement of this.retiring)this.lifetime.cleanup(()=>retirement);
      for(const entry of [...this.entries.values()])entry.close();
    },()=>this.context.emitDestroy());
  }
}
