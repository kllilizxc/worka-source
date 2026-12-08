/** Runs only the separately installed bridge probe against an owned, model-free
 * Fake fixture. No ordinary App clicks, model calls or EventKit writes. */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve,sep} from 'node:path';

const root=await realpath(process.cwd());
const base=await realpath(resolve(process.argv[2]??''));
const simulator=process.argv[3];
assert.ok(dirname(base)===join(root,'.verification')&&/^ios-(host|package)-/.test(basename(base))&&simulator,
  'Supply an owned fixture directory and the dedicated simulator UUID');
const session=JSON.parse(await readFile(join(base,'session.json'),'utf8'));
assert.equal(session.base,base);
const url=new URL(session.url);
assert.ok(url.protocol==='http:'&&url.hostname==='127.0.0.1'&&url.port&&url.pathname==='/workbench/'
  &&!url.username&&!url.password&&!url.search&&!url.hash,'Only owned loopback Workbench fixtures are allowed');
if(basename(base).startsWith('ios-package-')){
  const result=JSON.parse(await readFile(join(base,'result.json'),'utf8'));
  assert.ok(result.base===base&&result.workaArchiveInstalled&&result.reinstalled&&result.shutdownClean
    &&result.modelConfigured===false,'Use a verified model-free installed package fixture');
}
const inventory=JSON.parse(execFileSync('xcrun',['simctl','list','devices','available','--json'],{encoding:'utf8'}));
const device=Object.values(inventory.devices).flat().find((item:any)=>item.udid===simulator) as {name:string;state:string}|undefined;
assert.ok(device?.name==='Worka Native Acceptance'&&device.state==='Booted','Use only the dedicated booted acceptance simulator');
const credential=JSON.parse(await readFile(join(base,'credential.json'),'utf8'));
const native=JSON.parse(await readFile(join(base,'native-fixture.json'),'utf8'));
assert.ok(new URL(native.url).origin===url.origin,'Fixture origins must match');
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
assert.ok([credential.instanceId,credential.deviceId,credential.noteId,native.requestId].every(id=>typeof id==='string'&&uuid.test(id)),
  'Fixture identities must be lowercase UUIDs');
assert.ok(typeof credential.token==='string'&&credential.token===native.token&&credential.token.length<=512,
  'Use the matching private synthetic device credential');
async function get(path:string){
  const response=await fetch(new URL('/worka-mobile/v1/'+path,url),{
    headers:{authorization:'Bearer '+credential.token},signal:AbortSignal.timeout(10000)});
  assert.ok(response.ok,'The synthetic device-scoped read must succeed');
  return response.json();
}
const info=await get('info');
assert.ok(info.instanceId===credential.instanceId&&info.deviceId===credential.deviceId&&info.noteId===credential.noteId
  &&info.adapterMode==='fake','Only a matching Fake device is allowed');
const before=await get('actions/'+native.requestId);
assert.ok(before.adapterMode==='fake'&&before.status==='succeeded','Use the completed synthetic lifecycle action');
const fakeDirectory=await realpath(native.localDataPath);
assert.ok(fakeDirectory.startsWith(base+sep),'The Fake store must belong to this fixture');
const fingerprint=async()=>createHash('sha256').update(await readFile(join(fakeDirectory,'fake.sqlite'))).digest('hex');
const beforeFake=await fingerprint();
const bundle='dev.worka.bridgeprobe';
const directory=join(execFileSync('xcrun',['simctl','get_app_container',simulator,bundle,'data'],{encoding:'utf8'}).trim(),'Documents');
await mkdir(directory,{recursive:true});
function terminate(){try{execFileSync('xcrun',['simctl','terminate',simulator,bundle],{stdio:'ignore',timeout:15000})}catch{}}
const fixture=join(directory,'bridge-fixture.json');
const resultFile=join(directory,'bridge-result.json');
const nativeFile=join(directory,'bridge-native-load.json');
const expected=['mainFrameReply','settingsDispatch','deviceActionRead','missingActionRejected','invalidRequestsRejected',
  'rejectedSubframeKeepsMainBridge','iframeRejected','lateReplyRejected','handlerRemoved','nonWorkbenchDocumentRejected',
  'otherOriginNavigationRejected'];
try{
  terminate();
  for(const path of [fixture,resultFile,nativeFile])await rm(path,{force:true});
  await writeFile(fixture,JSON.stringify({url:url.href,token:credential.token,instanceId:credential.instanceId,
    deviceId:credential.deviceId,noteId:credential.noteId,requestId:native.requestId}),{mode:0o600,flag:'wx'});
  execFileSync('xcrun',['simctl','launch',simulator,bundle],{stdio:'ignore',timeout:15000});
  const deadline=Date.now()+90000;
  let result:any;
  while(Date.now()<deadline){
    try{result=JSON.parse(await readFile(resultFile,'utf8'));break}catch{}
    await new Promise(done=>setTimeout(done,100));
  }
  assert.ok(result,'Bridge probe result timed out');
  await writeFile(join(base,'simulator-bridge-result.json'),JSON.stringify(result,null,2),{mode:0o600});
  assert.ok(result.passed===true&&Object.keys(result.checks).length===expected.length&&expected.every(key=>result.checks[key]===true),
    'Inspect the private bridge result; all eleven checks must pass');
  assert.ok(result.productionCoordinator===true&&result.actualDeviceSession===true&&result.realWKWebView===true
    &&result.simulatorOnly===true&&result.realEventKit===false&&result.modelConfigured===false&&result.ordinaryAppButtons===false
    &&result.cleanupComplete===true,
    'The result must identify its actual validation scope');
  const after=await get('actions/'+native.requestId);
  assert.deepEqual([after.envelope.requestId,after.envelope.payloadHash,after.attemptId,after.status,after.adapterMode],
    [before.envelope.requestId,before.envelope.payloadHash,before.attemptId,before.status,before.adapterMode]);
  assert.equal(await fingerprint(),beforeFake,'A bridge read must not change the existing Fake store');
  const nativeLoad=JSON.parse(await readFile(nativeFile,'utf8'));
  await writeFile(join(base,'simulator-bridge-native-load.json'),JSON.stringify(nativeLoad,null,2),{mode:0o600});
  console.log(JSON.stringify({passed:true,checks:expected.length,productionCoordinator:true,actualDeviceSession:true,
    realWKWebView:true,actionUnchanged:true,fakeStoreUnchanged:true,ordinaryAppButtons:false,modelConfigured:false}));
}finally{
  terminate();
  await rm(fixture,{force:true});
}
