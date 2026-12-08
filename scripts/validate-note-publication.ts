import { spawn } from 'node:child_process';
import type { RuntimeHost } from '../src/runtime/types';
/** Build/release checks run locally without a DSH profile, credentials, models or deliveries. */
export function publicationValidationHost(noteId: string): RuntimeHost {
  const unavailable = async (): Promise<never> => { throw new Error('发布验证不允许外部操作'); };
  return {
    store: {} as RuntimeHost['store'],
    db: { read:async()=>undefined, list:async()=>({items:[]}), write:unavailable, delete:unavailable },
    notes: { read:async()=>({id:noteId,name:noteId,stateRef:`${noteId}:state`}), lookup:unavailable,create:unavailable },
    agent: {} as RuntimeHost['agent'], schedules:{} as RuntimeHost['schedules'], notifications:{} as RuntimeHost['notifications'],
    resources:{ read:unavailable,hold:async()=>()=>{} },
    subprocess: { spawn: async spec => {
      const child = spawn(spec.command,spec.args??[],{cwd:spec.cwd,env:{...process.env,...spec.env},stdio:'pipe'});
      const done = new Promise<{code:number|null;signal?:string}>((ok,fail)=>{child.on('error',fail);child.on('exit',(code,signal)=>ok({code,...(signal?{signal}:{})}));});
      return {stdin:{write:chunk=>{child.stdin!.write(chunk);},end:()=>{child.stdin!.end();}},stdout:child.stdout!,stderr:child.stderr!,wait:()=>done,kill:signal=>{child.kill(signal as NodeJS.Signals??'SIGTERM');}};
    } },
  };
}
