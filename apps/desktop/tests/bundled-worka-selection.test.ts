import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { selectBundledWorka } from '../src/bundled-worka';

const roots: string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function file(path:string,value:unknown){await mkdir(dirname(path),{recursive:true});await writeFile(path,typeof value==='string'?value:JSON.stringify(value));}
async function fixture(version='1.0.0',change:Record<string,unknown>={}){
  const root=await mkdtemp(resolve(tmpdir(),'worka-selection-'));roots.push(root);
  const runtime=resolve(root,'runtime'),profile=resolve(root,'dsh/profiles/web'),installed=resolve(profile,'node_modules/@realiz3r/worka');
  const bundledRoot=resolve(runtime,'node_modules/@realiz3r/worka');
  const updates={registry:'https://new.example.test',packageName:'@new/worka',github:'',workaRepository:'',repositories:{}};
  const bundled={name:'@realiz3r/worka',version:'1.1.0',workaDesktop:{protocolVersion:1,dataVersion:1},peerDependencies:{'@deepseek-ai/dsh':'*'},workaUpdates:updates};
  await file(resolve(runtime,'release.json'),{version:'1.1.0',dataVersion:1,node:process.versions.node});
  await file(resolve(bundledRoot,'package.json'),bundled);
  await file(resolve(runtime,'node_modules/@deepseek-ai/dsh/package.json'),{name:'@deepseek-ai/dsh',version:'0.2.0'});
  await symlink(resolve(import.meta.dir,'../../../node_modules'),resolve(bundledRoot,'node_modules'),'dir');
  const manifest={dependencies:{'@realiz3r/worka':'file:old.tgz',other:'1.0.0'}};
  await file(resolve(profile,'package.json'),manifest);
  await file(resolve(installed,'package.json'),{...bundled,version,workaUpdates:{...updates,packageName:'@old/worka'},...change});
  await file(resolve(installed,'local-code'),'preserve old code');await file(resolve(profile,'node_modules/other/data'),'preserve extension');
  await file(resolve(root,'dsh/workbench/data'),'preserve user data');
  return {root,runtime,profile,installed,manifest,updates};
}
test.each(['1.0.0','1.1.0'])('a compatible %s overlay is backed up and replaced with the official App defaults',async version=>{
  const f=await fixture(version);
  const result=await selectBundledWorka(f.root,f.runtime,f.manifest);
  expect(result.dependencies).toEqual({other:'1.0.0'});
  expect(await realpath(f.installed)).toBe(await realpath(resolve(f.runtime,'node_modules/@realiz3r/worka')));
  expect(JSON.parse(await readFile(resolve(f.installed,'package.json'),'utf8')).workaUpdates).toEqual(f.updates);
  const [id]=await readdir(resolve(f.root,'worka-bundle-backups'));
  expect(await readFile(resolve(f.root,'worka-bundle-backups',id!,'worka/local-code'),'utf8')).toBe('preserve old code');
  expect(await readFile(resolve(f.profile,'node_modules/other/data'),'utf8')).toBe('preserve extension');
  expect(await readFile(resolve(f.root,'dsh/workbench/data'),'utf8')).toBe('preserve user data');
  await selectBundledWorka(f.root,f.runtime,result);
  expect(await readdir(resolve(f.root,'worka-bundle-backups'))).toEqual([id!]);
});
test('a newer compatible Worka is preserved and never downgraded',async()=>{
  const f=await fixture('2.0.0');
  expect(await selectBundledWorka(f.root,f.runtime,f.manifest)).toEqual(f.manifest);
  expect(JSON.parse(await readFile(resolve(f.installed,'package.json'),'utf8')).version).toBe('2.0.0');
  await expect(readdir(resolve(f.root,'worka-bundle-backups'))).rejects.toThrow();
});
for(const field of ['protocolVersion','dataVersion'] as const)test(`a different ${field} preserves the installed package and profile`,async()=>{
  const f=await fixture('1.0.0',{workaDesktop:{protocolVersion:1,dataVersion:1,[field]:2}});
  await expect(selectBundledWorka(f.root,f.runtime,f.manifest)).rejects.toThrow('不兼容');
  expect(JSON.parse(await readFile(resolve(f.profile,'package.json'),'utf8'))).toEqual(f.manifest);
  expect(await readFile(resolve(f.installed,'local-code'),'utf8')).toBe('preserve old code');
  await expect(readdir(resolve(f.root,'worka-bundle-backups'))).rejects.toThrow();
});
test('a newer incompatible Worka fails before any profile mutation',async()=>{
  const f=await fixture('2.0.0',{peerDependencies:{'@deepseek-ai/dsh':'>=99'}});
  await expect(selectBundledWorka(f.root,f.runtime,f.manifest)).rejects.toThrow('DSH');
  expect(JSON.parse(await readFile(resolve(f.profile,'package.json'),'utf8'))).toEqual(f.manifest);
  expect(await readFile(resolve(f.installed,'local-code'),'utf8')).toBe('preserve old code');
});
