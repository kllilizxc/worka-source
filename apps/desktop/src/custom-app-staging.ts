import { constants } from 'node:fs';
export { removeStagingDirectory } from './staging-removal';
import { removeStagingDirectory } from './staging-removal';
import { lstat, open, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { running } from './app-update-helper';

const markerName='staging-owner.json';
/** Must be the first operation after mkdtemp: no bulk data exists without this marker. */
export async function markStaging(directory:string, target:string, root:string, pid:number) {
 await writeFile(join(directory,markerName),JSON.stringify({format:1,target,root,pid}),{mode:0o600,flag:'wx'});
}
/** A directory without a transaction is removed only with an owned private marker and a dead creator. */
export async function cleanOrphanStaging(target:string, root:string) {
 const parent=dirname(target), uid=process.getuid?.(); if(uid===undefined)return;
 for(const name of await readdir(parent)) {
  if(!/^\.worka-update-[A-Za-z0-9]{6}$/.test(name))continue;
  const directory=join(parent,name), marker=join(directory,markerName);
  try {
   const dir=await lstat(directory); if(!dir.isDirectory() || dir.uid!==uid || (dir.mode&0o777)!==0o700)continue;
   try {await lstat(join(directory,'transaction.json'));continue;} catch(error) {if((error as NodeJS.ErrnoException).code!=='ENOENT')continue;}
   const markerFile=await open(marker,constants.O_RDONLY|constants.O_NOFOLLOW);
   let value:any;
   try {const info=await markerFile.stat();if(!info.isFile() || info.uid!==uid || (info.mode&0o777)!==0o600 || info.size>4096)continue;value=JSON.parse(await markerFile.readFile('utf8'));} finally {await markerFile.close();}
   if(!value || Object.keys(value).sort().join(',')!=='format,pid,root,target' || value.format!==1 || value.root!==root || value.target!==target || !Number.isSafeInteger(value.pid) || value.pid<=1 || running(value.pid))continue;
   await removeStagingDirectory(directory);
  } catch { continue; }
 }
}
