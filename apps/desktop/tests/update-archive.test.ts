import { test, expect } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { auditUpdateArchive } from '../src/update-archive';
test('archive audit permits internal links and rejects symlinks escaping the application', async()=>{
 const dir=await mkdtemp(join(tmpdir(),'worka-zip-audit-'));
 try { await mkdir(join(dir,'Worka.app/Contents/Frameworks'),{recursive:true}); await writeFile(join(dir,'Worka.app/Contents/Frameworks/x'),'x');
  await symlink('x',join(dir,'Worka.app/Contents/Frameworks/safe'));
  expect(spawnSync('/usr/bin/zip',['-qry','safe.zip','Worka.app'],{cwd:dir}).status).toBe(0);
  await auditUpdateArchive(join(dir,'safe.zip'));
  await symlink('../../../../outside',join(dir,'Worka.app/Contents/Frameworks/unsafe'));
  expect(spawnSync('/usr/bin/zip',['-qry','unsafe.zip','Worka.app'],{cwd:dir}).status).toBe(0);
  await expect(auditUpdateArchive(join(dir,'unsafe.zip'))).rejects.toThrow('escapes');
 } finally {await rm(dir,{recursive:true,force:true});}
});

test('ZIP64 directory is validated and reports the expanded size', async()=>{
 const {readFile}=await import('node:fs/promises');
 const dir=await mkdtemp(join(tmpdir(),'worka-zip64-audit-'));
 try {
  await mkdir(join(dir,'Worka.app'),{recursive:true});await writeFile(join(dir,'Worka.app/file'),'hello');
  expect(spawnSync('/usr/bin/zip',['-qry','input.zip','Worka.app'],{cwd:dir}).status).toBe(0);
  const input=await readFile(join(dir,'input.zip')),position=input.length-22,eocd=Buffer.from(input.subarray(position));
  expect(eocd.readUInt32LE(0)).toBe(0x06054b50);
  const count=eocd.readUInt16LE(10),length=eocd.readUInt32LE(12),start=eocd.readUInt32LE(16);
  const record=Buffer.alloc(56);record.writeUInt32LE(0x06064b50);record.writeBigUInt64LE(44n,4);record.writeUInt16LE(45,12);record.writeUInt16LE(45,14);
  record.writeBigUInt64LE(BigInt(count),24);record.writeBigUInt64LE(BigInt(count),32);record.writeBigUInt64LE(BigInt(length),40);record.writeBigUInt64LE(BigInt(start),48);
  const locator=Buffer.alloc(20);locator.writeUInt32LE(0x07064b50);locator.writeBigUInt64LE(BigInt(position),8);locator.writeUInt32LE(1,16);
  eocd.writeUInt16LE(0xffff,8);eocd.writeUInt16LE(0xffff,10);
  const zip=Buffer.concat([input.subarray(0,position),record,locator,eocd]);await writeFile(join(dir,'zip64.zip'),zip);
  expect(await auditUpdateArchive(join(dir,'zip64.zip'))).toBe(5);
  const broken=Buffer.from(zip);broken.writeUInt32LE(2,position+56+16);await writeFile(join(dir,'multidisk.zip'),broken);
  await expect(auditUpdateArchive(join(dir,'multidisk.zip'))).rejects.toThrow('ZIP64 locator');
  const inconsistent=Buffer.from(zip);inconsistent.writeBigUInt64LE(BigInt(count+1),position+24);await writeFile(join(dir,'inconsistent.zip'),inconsistent);
  await expect(auditUpdateArchive(join(dir,'inconsistent.zip'))).rejects.toThrow('Inconsistent ZIP64');
  const missingExtra=Buffer.from(zip);missingExtra.writeUInt32LE(0xffffffff,start+24);await writeFile(join(dir,'missing-extra.zip'),missingExtra);
  await expect(auditUpdateArchive(join(dir,'missing-extra.zip'))).rejects.toThrow('ZIP64');
 } finally {await rm(dir,{recursive:true,force:true});}
});

test('case, Unicode normalization and symlink aliases cannot escape archive auditing', async()=>{
 const dir=await mkdtemp(join(tmpdir(),'worka-zip-fold-'));
 const script=String.raw`
import sys, zipfile, stat
p=sys.argv[1]
with zipfile.ZipFile(p+'/case.zip','w') as z:
 z.writestr('Worka.app/Contents/Foo','a');z.writestr('Worka.app/Contents/foo','b')
with zipfile.ZipFile(p+'/unicode.zip','w') as z:
 z.writestr('Worka.app/Contents/Caf\u00e9','a');z.writestr('Worka.app/Contents/Cafe\u0301','b')
with zipfile.ZipFile(p+'/alias.zip','w') as z:
 info=zipfile.ZipInfo('Worka.app/Contents/Link');info.create_system=3;info.external_attr=(stat.S_IFLNK|0o777)<<16
 z.writestr(info,'elsewhere');z.writestr('Worka.app/Contents/link/file','x')
with zipfile.ZipFile(p+'/local64.zip','w') as z:
 with z.open('Worka.app/Contents/x','w',force_zip64=True) as f:f.write(b'hello')
`;
 try {
  expect(spawnSync('/usr/bin/python3',['-c',script,dir]).status).toBe(0);
  for(const file of ['case.zip','unicode.zip']) await expect(auditUpdateArchive(join(dir,file))).rejects.toThrow('Duplicate');
  await expect(auditUpdateArchive(join(dir,'alias.zip'))).rejects.toThrow('symlink');
  expect(await auditUpdateArchive(join(dir,'local64.zip'))).toBe(5);
 } finally {await rm(dir,{recursive:true,force:true});}
});

test('symlink chains cannot escape after resolving aliases and cycles are rejected',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'worka-zip-chain-'));
 const script=String.raw`
import sys, zipfile, stat
p=sys.argv[1]
def link(z,name,target):
 i=zipfile.ZipInfo(name);i.create_system=3;i.external_attr=(stat.S_IFLNK|0o777)<<16;z.writestr(i,target)
with zipfile.ZipFile(p+'/escape.zip','w') as z:
 link(z,'Worka.app/deep/alias','..');link(z,'Worka.app/x','deep/ALIAS/../outside')
with zipfile.ZipFile(p+'/cycle.zip','w') as z:
 link(z,'Worka.app/a','B');link(z,'Worka.app/b','a')
with zipfile.ZipFile(p+'/valid.zip','w') as z:
 link(z,'Worka.app/Framework/Versions/Current','A');link(z,'Worka.app/Framework/Foo','Versions/Current/Foo')
`;
 try {
  expect(spawnSync('/usr/bin/python3',['-c',script,dir]).status).toBe(0);
  await expect(auditUpdateArchive(join(dir,'escape.zip'))).rejects.toThrow('escapes');
  await expect(auditUpdateArchive(join(dir,'cycle.zip'))).rejects.toThrow('cycle');
  expect(await auditUpdateArchive(join(dir,'valid.zip'))).toBeGreaterThan(0);
 } finally {await rm(dir,{recursive:true,force:true});}
});
