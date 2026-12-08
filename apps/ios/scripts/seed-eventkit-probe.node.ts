/** Opt-in EventKit/real DSH HTTP fixture. Only a dev-host.ts owned profile and
 * a simctl device are accepted; no model or personal host configuration. */
import {execFileSync} from 'node:child_process';
import {readFile,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const root=process.cwd(),base=resolve(process.argv[2]??''),simulator=process.argv[3],connector=process.argv[4];
assert.ok(base.startsWith(join(root,'.verification/ios-host-'))&&simulator&&connector,'Supply the owned dev-host directory, simulator UUID and connector checkout');
const session=JSON.parse(await readFile(join(base,'session.json'),'utf8'));
assert.equal(session.base,base);
const origin=new URL(session.url).origin;assert.equal(new URL(origin).hostname,'127.0.0.1');
const documentDirectory=join(execFileSync('xcrun',['simctl','get_app_container',simulator,'dev.worka.eventkitprobe','data'],{encoding:'utf8'}).trim(),'Documents');
const connection=JSON.parse(await readFile(join(base,'data/connection.json'),'utf8'));
assert.equal(new URL(connection.url).origin,origin);
async function rpc(method:string,input:unknown){
 const response=await fetch(connection.url,{method:'POST',headers:{'content-type':'application/json','x-workbench-token':connection.token},body:JSON.stringify({protocolVersion:connection.protocolVersion,method,input})});
 assert.ok(response.ok);return (await response.json()).data;
}
const desktop=await rpc('desktop.create',{name:'EventKit synthetic HTTP fixture'});
const note=await rpc('note.create',{desktopId:desktop.id,name:'EventKit synthetic HTTP receipt',initialState:{installationFixture:true}});
const {MobileLedger}=await import(pathToFileURL(resolve(connector,'src/ledger.ts')).href);
const ledger=new MobileLedger(join(base,'data/worka-mobile/ledger.sqlite'));
try{
 const enrolled=ledger.enroll(note.id);
 await rm(join(documentDirectory,'http-ready.json'),{force:true});
 await writeFile(join(documentDirectory,'http-fixture.json'),JSON.stringify({url:origin,token:enrolled.token}),{mode:0o600});
 console.log('EventKit fixture ready; launch the separate simulator probe');
 let ready:{deviceId:string;listRef:string}|undefined;
 const deadline=Date.now()+150000;
 while(Date.now()<deadline&&!ready){
  try{ready=JSON.parse(await readFile(join(documentDirectory,'http-ready.json'),'utf8'))}catch{}
  if(!ready)await new Promise(done=>setTimeout(done,200));
 }
 assert.ok(ready,'Probe did not select a synthetic reminder list');assert.equal(ready.deviceId,enrolled.device.id);
 const action=ledger.authorizeAndEnqueue(enrolled.device.id,'eventkit-http-fixture',{title:'Worka Synthetic HTTP Reminder',dueAt:new Date(Math.floor((Date.now()+3600000)/1000)*1000).toISOString().replace('.000Z','Z'),timeZone:'UTC',listRef:ready.listRef},{sessionId:'synthetic-eventkit-session',messageId:'synthetic-eventkit-message',kind:'explicit-request'});
 while(Date.now()<deadline&&ledger.get(enrolled.device.id,action.requestId).status!=='succeeded')await new Promise(done=>setTimeout(done,200));
 const saved=ledger.get(enrolled.device.id,action.requestId);assert.equal(saved.status,'succeeded');assert.equal(saved.adapterMode,'eventkit');
 let result:any;
 while(Date.now()<deadline){
  try{result=JSON.parse(await readFile(join(documentDirectory,'eventkit-probe-result.json'),'utf8'));if(result.eventkitHTTPReceipt)break}catch{}
  await new Promise(done=>setTimeout(done,100));
 }
 assert.equal(result?.passed,true);assert.equal(result?.eventkitHTTPReceipt,true);assert.equal(result?.eventkitHTTPAttemptPreserved,true);assert.equal(result?.syntheticCalendarsRemoved,true);
 await writeFile(join(base,'eventkit-http-result.json'),JSON.stringify({...result,modelConfigured:false},null,2));
 console.log(JSON.stringify({eventkitHTTPReceipt:true,syntheticCalendarsRemoved:true,modelConfigured:false}));
}finally{ledger.close();await rm(join(documentDirectory,'http-fixture.json'),{force:true})}
