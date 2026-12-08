import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, stat, symlink, writeFile, chmod, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertCandidateSpace, prepareCustomInstall } from '../src/custom-app-installer';
import { cleanOrphanStaging, markStaging, removeStagingDirectory } from '../src/custom-app-staging';

test('space check includes uncompressed candidate and a safety margin', async()=>{
 const fake=(bytes:bigint)=>async()=>({bavail:bytes,bsize:1n});
 const required=512n*1024n*1024n+200n;
 await assertCandidateSpace('/irrelevant',200,fake(required));
 await expect(assertCandidateSpace('/irrelevant',200,fake(required-1n))).rejects.toThrow('磁盘可用空间不足');
});
test('only dead, owned staging directories for this installation are cleaned',async()=>{
 const parent=await mkdtemp(join(tmpdir(),'worka-staging-test-')), target=join(parent,'Worka.app'), root=join(parent,'root');
 const mk=async(s:string)=>{const path=join(parent,'.worka-update-'+s);await mkdir(path,{mode:0o700});return path;};
 try {
  const dead=await mk('AAAAAA'),live=await mk('BBBBBB'),other=await mk('CCCCCC'),unknown=await mk('DDDDDD'),transaction=await mk('EEEEEE'),link=join(parent,'.worka-update-FFFFFF'), malformed=await mk('GGGGGG');
  await markStaging(dead,target,root,2147483647);await markStaging(live,target,root,process.pid);await markStaging(other,target,root+'/other',2147483647);await markStaging(transaction,target,root,2147483647);await writeFile(join(transaction,'transaction.json'),'{}');await symlink(dead,link);await writeFile(join(malformed,'staging-owner.json'),'not json',{mode:0o600});
  await cleanOrphanStaging(target,root);
  await expect(stat(dead)).rejects.toThrow();for(const path of [live,other,unknown,transaction,malformed])expect((await stat(path)).isDirectory()).toBe(true);
 } finally {await rm(parent,{recursive:true,force:true});}
});

test('translocated App gives a location remedy without attempting extraction',async()=>{
 await expect(prepareCustomInstall({archive:'/unused',target:'/private/tmp/AppTranslocation/temporary/Worka.app',root:'/unused',helper:'/unused',swap:'/unused',node:'/unused',pid:process.pid,manifest:{version:'1.0.0',edition:'external',arch:'arm64',tag:'v1.0.0',asset:'Worka-test.zip',size:1,sha512:''}})).rejects.toThrow('请先将 Worka 移到可写目录');
});

test('non-writable installation folder gives a location remedy',async()=>{
 if(process.platform!=='darwin')return;
 const original=await mkdtemp(join(tmpdir(),'worka-readonly-test-')), parent=await realpath(original), target=join(parent,'Worka.app');
 try { await mkdir(target);await chmod(parent,0o500);
  await expect(prepareCustomInstall({archive:'/unused',target,root:'/unused',helper:'/unused',swap:'/unused',node:'/unused',pid:process.pid,manifest:{version:'1.0.0',edition:'external',arch:'arm64',tag:'v1.0.0',asset:'Worka-test.zip',size:1,sha512:''}})).rejects.toThrow('请先将 Worka 移到可写目录');
 } finally {await chmod(parent,0o700);await rm(parent,{recursive:true,force:true});}
});

test('staging directory removal disables Electron asar interception during cleanup and restores prior state',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'worka-staging-asar-')), asarFile=join(dir,'Worka.app/Contents/Resources/app.asar');
 await mkdir(join(dir,'Worka.app/Contents/Resources'),{recursive:true});
 await writeFile(asarFile,'archive');
 const electronProcess=process as Omit<NodeJS.Process,'noAsar'> & {noAsar?:boolean};
 electronProcess.noAsar=false;
 try {
  await removeStagingDirectory(dir);
  await expect(stat(dir)).rejects.toThrow();
  expect(electronProcess.noAsar).toBe(false);
 } finally {
  delete electronProcess.noAsar;
  await rm(dir,{recursive:true,force:true});
 }
});

test('other event-loop work cannot observe the temporary process-wide asar override',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'worka-staging-overlap-'));
 for(let i=0;i<128;i++)await writeFile(join(dir,`file-${i}`),'x');
 const electronProcess=process as Omit<NodeJS.Process,'noAsar'> & {noAsar?:boolean};electronProcess.noAsar=false;
 try {
  const observed=new Promise<boolean|undefined>(resolve=>setImmediate(()=>resolve(electronProcess.noAsar)));
  const removing=removeStagingDirectory(dir);
  expect(await observed).toBe(false);
  await removing;
  expect(electronProcess.noAsar).toBe(false);
 } finally {delete electronProcess.noAsar;await rm(dir,{recursive:true,force:true});}
});
