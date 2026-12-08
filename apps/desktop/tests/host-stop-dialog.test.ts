import {expect,test} from 'bun:test';
import {EventEmitter} from 'node:events';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('../src/main.ts',import.meta.url),'utf8');
const start=source.indexOf('async function stopHost('),end=source.indexOf('\nasync function confirmActive()',start);
const executable=new Bun.Transpiler({loader:'ts'}).transformSync(source.slice(start,end));

test('late graceful host exit dismisses the asynchronous parented shutdown sheet',async()=>{
  const host=Object.assign(new EventEmitter(),{child:{} as object|undefined,stop:async()=>false,forceStop:async()=>{throw Error('Must not force a graceful exit')}});
  const window={isDestroyed:()=>false};let parent:unknown;
  const dialog={showMessageBox:(owner:unknown,options:{signal:AbortSignal})=>{
    parent=owner;
    return new Promise(resolve=>{
      options.signal.addEventListener('abort',()=>resolve({response:0}),{once:true});
      setTimeout(()=>{host.child=undefined;host.emit('stopped')},0);
    });
  }};
  const stop=new Function('host','window','dialog','ui','show',executable+';return stopHost;')(host,window,dialog,(s:string)=>s,()=>{});
  expect(await stop()).toBe(true);expect(parent).toBe(window);expect(host.listenerCount('stopped')).toBe(0);
});

test('normal shutdown needs no dialog',async()=>{
  const stop=new Function('host','window','dialog','ui','show',executable+';return stopHost;')({stop:async()=>true},{},{showMessageBox(){throw Error('Unexpected dialog')}},(s:string)=>s,()=>{});
  expect(await stop()).toBe(true);
});

test('active-work confirmation is a parented, abortable sheet', async () => {
  const start=source.indexOf('async function confirmActive()'), end=source.indexOf('\nasync function quit()',start);
  const executable=new Bun.Transpiler({loader:'ts'}).transformSync(source.slice(start,end));
  const owner={isDestroyed:()=>false}, signal=new AbortController().signal;
  const host={port:1,request:async()=>({active:true})}; let seenOwner:unknown, seenSignal:unknown;
  const dialog={showMessageBox:async (parent:unknown,options:{signal:AbortSignal})=>{seenOwner=parent;seenSignal=options.signal;return {response:1};}};
  const confirm=new Function('host','window','dialog','ui','show','log','confirmActiveWork',executable+';return confirmActive;')(
    host,owner,dialog,(s:string)=>s,()=>{},()=>{},async (active:()=>Promise<boolean>,ask:(signal:AbortSignal)=>Promise<boolean>)=>await active() && await ask(signal));
  expect(await confirm()).toBe(true);expect(seenOwner).toBe(owner);expect(seenSignal).toBe(signal);
});
