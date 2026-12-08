/** Explicit owned dev-host + dedicated simulator only. This kills only the
 * separate dev.worka.recoveryprobe app, never Worka or a personal process. */
import {execFileSync} from 'node:child_process';
import {mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const root=process.cwd(),base=resolve(process.argv[2]??''),simulator=process.argv[3],connector=process.argv[4];
assert.ok(base.startsWith(join(root,'.verification/ios-host-'))&&simulator&&connector,'Supply the owned dev-host, dedicated simulator UUID and connector');
const session=JSON.parse(await readFile(join(base,'session.json'),'utf8'));assert.equal(session.base,base);
const origin=new URL(session.url).origin;assert.equal(new URL(origin).hostname,'127.0.0.1');
const inventory=JSON.parse(execFileSync('xcrun',['simctl','list','devices','--json'],{encoding:'utf8'}));
const device=Object.values(inventory.devices).flat().find((item:any)=>item.udid===simulator) as {name:string;state:string}|undefined;
assert.ok(device?.name.startsWith('Worka Native Acceptance')&&device.state==='Booted','Use the dedicated Worka Native Acceptance simulator');
const bundle='dev.worka.recoveryprobe';
const directory=join(execFileSync('xcrun',['simctl','get_app_container',simulator,bundle,'data'],{encoding:'utf8'}).trim(),'Documents');await mkdir(directory,{recursive:true});
const connection=JSON.parse(await readFile(join(base,'data/connection.json'),'utf8'));assert.equal(new URL(connection.url).origin,origin);
async function rpc(method:string,input:unknown){
 const response=await fetch(connection.url,{method:'POST',headers:{'content-type':'application/json','x-workbench-token':connection.token},body:JSON.stringify({protocolVersion:connection.protocolVersion,method,input})});
 assert.ok(response.ok);const result=await response.json();assert.equal(result.ok,true);return result.data;
}
const desktop=await rpc('desktop.create',{name:'Simulator recovery synthetic fixture'});
const note=await rpc('note.create',{desktopId:desktop.id,name:'Simulator recovery synthetic attempts',initialState:{installationFixture:true}});
const {MobileLedger}=await import(pathToFileURL(resolve(connector,'src/ledger.ts')).href);
const ledger=new MobileLedger(join(base,'data/worka-mobile/ledger.sqlite'));
const runId=randomUUID();
function terminate(){try{execFileSync('xcrun',['simctl','terminate',simulator,bundle],{stdio:'ignore',timeout:15000})}catch{}}
async function waitFile(name:string){
 const deadline=Date.now()+60000;
 while(Date.now()<deadline){try{return JSON.parse(await readFile(join(directory,name),'utf8'))}catch{}await new Promise(done=>setTimeout(done,100))}
 throw Error('Probe checkpoint/result timeout: '+name);
}
const results:unknown[]=[];
try{
 for(const mode of ['before-start','after-start','before-save','after-save','after-receipt']){
  terminate();await rm(join(directory,'checkpoint.json'),{force:true});await rm(join(directory,'recovery-result.json'),{force:true});
  const enrolled=ledger.enroll(note.id,undefined,'fake');ledger.setScope(enrolled.device.id,'fake-list');
  const action=ledger.authorizeAndEnqueue(enrolled.device.id,runId+':'+mode,{title:'Synthetic '+mode,dueAt:new Date(Math.floor((Date.now()+3600000)/1000)*1000).toISOString().replace('.000Z','Z'),timeZone:'UTC',listRef:'fake-list'},{sessionId:'synthetic-recovery',messageId:mode,kind:'explicit-request'});
  const config={url:origin,instanceId:ledger.instanceId,deviceId:enrolled.device.id,requestId:action.requestId,mode};
  await writeFile(join(directory,'recovery-fixture.json'),JSON.stringify({...config,phase:'begin',token:enrolled.token}),{mode:0o600});
  execFileSync('xcrun',['simctl','launch',simulator,bundle],{stdio:'ignore',timeout:15000});
  const checkpoint=await waitFile('checkpoint.json');assert.equal(checkpoint.checkpoint,mode);assert.equal(checkpoint.requestId,action.requestId);
  const prior=ledger.get(enrolled.device.id,action.requestId);terminate();
  await writeFile(join(directory,'recovery-fixture.json'),JSON.stringify({...config,phase:'resume'}),{mode:0o600});
  execFileSync('xcrun',['simctl','launch',simulator,bundle],{stdio:'ignore',timeout:15000});
  const result=await waitFile('recovery-result.json');assert.equal(result.passed,true,'Inspect the private simulator recovery result');
  const after=ledger.get(enrolled.device.id,action.requestId);if(prior.attemptId)assert.equal(after.attemptId,prior.attemptId);
  assert.equal(after.attemptId,result.attemptId);assert.equal(after.status,mode==='before-save'?'unknown':'succeeded');
  results.push(result);console.log(JSON.stringify({mode,passed:true,fakeObjectCount:result.fakeObjectCount}));
 }
 await writeFile(join(base,'simulator-recovery-result.json'),JSON.stringify({passed:true,results,modelConfigured:false,realEventKit:false},null,2));
}finally{terminate();ledger.close();await rm(join(directory,'recovery-fixture.json'),{force:true})}
