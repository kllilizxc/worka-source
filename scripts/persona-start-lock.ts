/** Serialize persona launches that align this checkout's shared DSH links. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function processStarted(pid:number):string|undefined {
  const result=spawnSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8'});
  return result.status===0 ? result.stdout.trim() || undefined : undefined;
}
export async function withPersonaStartLock<T>(lock:string, run:()=>Promise<T>, timeoutMs=120000):Promise<T> {
  const owner={pid:process.pid,started:processStarted(process.pid)};
  if (!owner.started) throw Error('Cannot verify persona launcher process identity');
  const deadline=Date.now()+timeoutMs; let staleSince:number|undefined;
  for (;;) {
    try {
      mkdirSync(lock,{mode:0o700});
      try { writeFileSync(join(lock,'owner.json'),JSON.stringify(owner),{mode:0o600}); }
      catch (error) { rmSync(lock,{recursive:true,force:true}); throw error; }
      break;
    } catch (error:any) {
      if (error.code !== 'EEXIST') throw error;
      let prior:{pid:number;started:string}|undefined;
      try { prior=JSON.parse(readFileSync(join(lock,'owner.json'),'utf8')); } catch { /* Owner may still be publishing identity. */ }
      const stale=!!prior && Number.isInteger(prior.pid) && !!prior.started && processStarted(prior.pid)!==prior.started;
      staleSince=stale ? staleSince ?? Date.now() : undefined;
      if (staleSince && Date.now()-staleSince>500) throw Error(`Stale persona startup lock at ${lock} (PID ${prior!.pid} no longer has the recorded identity). After confirming it is stopped, remove this lock directory and retry.`);
      if (Date.now()>=deadline) throw Error(`Timed out waiting for persona startup lock at ${lock}; inspect its owner before removing it.`);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  }
  try { return await run(); }
  finally { rmSync(lock,{recursive:true,force:true}); }
}
