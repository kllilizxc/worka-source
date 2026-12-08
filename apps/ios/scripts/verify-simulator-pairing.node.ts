/** Separate synthetic owner carrier, not an installed DSH end-to-end test.
 * Uses the production transport classes and actual simulator App session source.
 * Serves a fixed Workbench document; no relay, model or general RPC. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {appendFile,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {RemoteAccessAuthority,type AccessRepository} from '../../../src/remote-access/authority';
import {RemoteApi} from '../../../src/remote-access/api';
import {OwnerGateway} from '../../../src/remote-access/owner-gateway';
import {NativeMobileGateway} from '../../../src/mobile-access/gateway';
import {NativeMobileRegistry} from '../../../src/mobile-access/registry';

const root=await realpath(process.cwd()),simulator=process.argv[2],connector=process.argv[3];
assert.ok(simulator&&connector,'Supply the dedicated simulator UUID and independent connector checkout');
const inventory=JSON.parse(execFileSync('xcrun',['simctl','list','devices','available','--json'],{encoding:'utf8'}));
const device=Object.values(inventory.devices).flat().find((item:any)=>item.udid===simulator) as {name:string;state:string}|undefined;
assert.ok(device?.name==='Worka Native Acceptance'&&device.state==='Booted','Use only the dedicated booted acceptance simulator');
const bundle='dev.worka.pairingprobe';
const directory=join(execFileSync('xcrun',['simctl','get_app_container',simulator,bundle,'data'],{encoding:'utf8'}).trim(),'Documents');
await mkdir(directory,{recursive:true});await mkdir(join(root,'.verification'),{recursive:true});
const base=await mkdtemp(join(root,'.verification/ios-pairing-'));
const {MobileLedger}=await import(pathToFileURL(resolve(connector,'src/ledger.ts')).href);
const {MobileNativeProvider}=await import(pathToFileURL(resolve(connector,'src/native-provider.ts')).href);
const ledger=new MobileLedger(join(base,'ledger.sqlite')),noteId=randomUUID(),label='Synthetic simulator pairing';
const provider=new MobileNativeProvider(ledger,{async note(){return {value:{mainSessionId:'synthetic-pairing-session'}}},
  async bindingNotes(){return [{noteId,title:'Synthetic pairing note'}]}});
let state:unknown;
const repository:AccessRepository={async read(){return structuredClone(state)},async update(change){state=structuredClone(change(structuredClone(state)))}};
const authority=new RemoteAccessAuthority(repository);await authority.ready;
const registry=new NativeMobileRegistry(),release=registry.register(provider);
let owner!:OwnerGateway,api!:RemoteApi,origin!:string;
const server=createServer((request,response)=>{void(async()=>{
  // Capture booleans before the owner gate strips its cookie/header identity.
  const observed={
    method:request.method,path:new URL(request.url!,origin).pathname,
    originAbsent:request.headers.origin===undefined,originMatches:request.headers.origin===origin,originNull:request.headers.origin==='null',
    fetchSite:request.headers['sec-fetch-site']??null,hasCookie:!!request.headers.cookie,
    mobileTransport:request.headers['x-worka-mobile-transport']==='1',hasBody:Number(request.headers['content-length']??0)>0,
  };
  response.once('finish',()=>{void appendFile(join(base,'http-metadata.jsonl'),JSON.stringify({...observed,status:response.statusCode})+'\n',{mode:0o600}).catch(()=>{})});
  if(await owner.handle(request,response))return;
  const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
  const headers=new Headers();for(const [key,value]of Object.entries(request.headers))if(typeof value==='string')headers.set(key,value);
  const result=await api.handle(new Request(new URL(request.url!,origin),{method:request.method,headers,
    body:['GET','HEAD'].includes(request.method!)?undefined:Buffer.concat(chunks)}));
  for(const [key,value]of result.headers)response.setHeader(key,value);
  response.writeHead(result.status).end(Buffer.from(await result.arrayBuffer()));
})().catch(()=>{if(!response.headersSent)response.writeHead(500);response.end()})});
await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
api=new RemoteApi(origin,authority,{async execute(){throw Error('Synthetic carrier has no general RPC')}});
owner=new OwnerGateway(origin,authority,{async handle(request,response){
  if(new URL(request.url!,origin).pathname!=='/workbench/'){response.writeHead(404).end();return}
  response.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'})
    .end('<!doctype html><meta charset="utf-8"><title>Synthetic owner Workbench</title><p>仅用于原生配对协议验证，不是 DSH 会话界面。</p>');
},close(){}},undefined,undefined,new NativeMobileGateway(origin,authority,registry));
const config=join(directory,'pairing-fixture.json'),checkpoint=join(directory,'pairing-checkpoint.json'),resultFile=join(directory,'pairing-result.json');
function terminate(){try{execFileSync('xcrun',['simctl','terminate',simulator,bundle],{stdio:'ignore',timeout:15000})}catch{}}
function launch(){execFileSync('xcrun',['simctl','launch',simulator,bundle],{stdio:'ignore',timeout:15000})}
async function waitFor(path:string,stage?:string){
  const deadline=Date.now()+60000;
  while(Date.now()<deadline){
    try{const value=JSON.parse(await readFile(path,'utf8'));if(!stage||value.stage===stage)return value}catch{}
    if(path!==resultFile){try{await readFile(resultFile);throw Error('Probe failed; inspect its private result')}catch(error:any){if(error.code!=='ENOENT')throw error}}
    await new Promise(done=>setTimeout(done,100));
  }
  throw Error('Probe checkpoint/result timeout');
}
let ownerId:string|undefined,bindingId:string|undefined;
try{
  terminate();
  for(const name of ['pairing-fixture.json','pairing-checkpoint.json','pairing-result.json','owner-approved','owner-revoked'])await rm(join(directory,name),{force:true});
  const invitation=await authority.beginPairing();
  const link=new URL('/pair',origin);link.hash=invitation.token;
  await writeFile(config,JSON.stringify({url:origin,phase:'begin',noteId,invitation:link.href}),{mode:0o600,flag:'wx'});
  launch();
  const requested=await waitFor(checkpoint,'owner-requested');ownerId=requested.ownerDeviceId;
  const access=await authority.status();
  assert.ok(access.devices.some(item=>item.id===ownerId&&item.label===label&&item.approved===false));
  await authority.approveDevice(ownerId!);await writeFile(join(directory,'owner-approved'),'synthetic approval');
  const pending=await waitFor(checkpoint,'binding-requested');bindingId=pending.bindingId;
  const bindings=(await provider.bindings()).filter((item:any)=>item.ownerDeviceId===ownerId);
  assert.ok(bindings.length===1&&bindings[0].bindingId===bindingId&&bindings[0].noteId===noteId
    &&bindings[0].adapterMode==='fake'&&bindings[0].status==='pending'&&bindings[0].label===label);
  assert.ok(Object.keys(pending.checks).length===4&&Object.values(pending.checks).every(value=>value===true));
  terminate();
  const approved=await authority.withOwnerIdentity(bindings[0],()=>provider.approveBinding(bindingId!,noteId));
  assert.ok(approved.bindingId===bindingId&&approved.ownerDeviceId===ownerId&&approved.adapterMode==='fake');
  await writeFile(config,JSON.stringify({url:origin,phase:'restore',noteId}),{mode:0o600});
  await rm(checkpoint,{force:true});launch();
  const connected=await waitFor(checkpoint,'connected');assert.equal(connected.ownerDeviceId,ownerId);assert.equal(connected.bindingId,bindingId);
  await authority.revokeDevice(ownerId!);await writeFile(join(directory,'owner-revoked'),'synthetic revocation');
  const result=await waitFor(resultFile);
  const expected=['ownerAndBindingRestored','actualDeviceSessionConnected','nativeBootstrapPostBody',
    'realWKOwnerBootstrapAndBridge','revokedOwnerBootstrapRejected','revokedMobileInfoRejected','noReminderExecuted'];
  assert.ok(result.passed===true&&result.phase==='restore'&&result.cleanupComplete===true&&result.actualNativePairingSession===true
    &&result.actualDeviceSession===true&&result.ordinaryAppButtons===false&&result.modelConfigured===false&&result.realEventKit===false
    &&result.fakeObjectCount===0&&Object.keys(result.checks).length===expected.length&&expected.every(key=>result.checks[key]===true),
    'Inspect the private result; all restored pairing checks must pass');
  await writeFile(join(base,'result.json'),JSON.stringify({...result,checks:{...pending.checks,...result.checks},
    processRestart:true,syntheticOwnerCarrier:true,installedDSHEndToEnd:false},null,2),{mode:0o600});
  console.log(JSON.stringify({evidence:base,passed:true,checks:11,actualNativePairingSession:true,actualDeviceSession:true,processRestart:true,
    realWKOwnerBootstrap:true,revoked:true,fakeObjectCount:0,ordinaryAppButtons:false,modelConfigured:false,installedDSHEndToEnd:false}));
}catch(error){
  try{await writeFile(join(base,'failure.json'),await readFile(resultFile),{mode:0o600})}catch{}
  throw error;
}finally{
  terminate();
  if(ownerId)await authority.revokeDevice(ownerId).catch(()=>{});
  if(bindingId)await Promise.resolve(provider.disableBinding(bindingId)).catch(()=>{});
  try{
    await writeFile(config,JSON.stringify({url:origin,phase:'cleanup',noteId}),{mode:0o600});
    await rm(resultFile,{force:true});launch();
    const cleanup=await waitFor(resultFile);assert.ok(cleanup.cleanupComplete===true);
  }finally{
    terminate();await rm(config,{force:true});
    await owner.close();await api.close();await release();await registry.close();await authority.close();ledger.close();
    server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));
  }
}
