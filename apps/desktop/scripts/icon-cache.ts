import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const iconSizes = {'icon.png':1024, 'window-icon.png':1024, 'tray.png':18, 'tray@2x.png':36} as const;
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** Include the exact HTML and rendering code/version, so any visual input invalidates the cache. */
export function iconFingerprint(html: string, trayHtml: string, renderer: Uint8Array, electronVersion: string) {
  return sha256(Buffer.from(JSON.stringify({html, trayHtml, rendererSha256:sha256(renderer), electronVersion})));
}
async function readRegular(path: string, max: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { const info=await file.stat(); if(!info.isFile() || info.size<1 || info.size>max) throw new Error('Invalid icon cache file'); return await file.readFile(); }
  finally { await file.close(); }
}
/** All inputs are validated before replacing any icon in the output directory. */
export async function installIconCache(directory: string, output: string, fingerprint: string) {
  const manifest=JSON.parse((await readRegular(join(directory,'manifest.json'),16*1024)).toString('utf8'));
  const names=Object.keys(iconSizes);
  if (!manifest || Object.keys(manifest).sort().join(',') !== 'files,fingerprint,version' || manifest.version !== 1 || manifest.fingerprint !== fingerprint || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files) || Object.keys(manifest.files).sort().join(',') !== [...names].sort().join(',')) throw new Error('图标缓存清单与当前构建不匹配');
  const icons = await Promise.all(names.map(async name => {
    const expected = manifest.files[name];
    if(typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('图标缓存摘要无效');
    const bytes=await readRegular(join(directory,name),10*1024*1024);
    const size=iconSizes[name as keyof typeof iconSizes];
    if(bytes.length<24 || !bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) || bytes.readUInt32BE(8)!==13 || bytes.toString('ascii',12,16)!=='IHDR' || bytes.readUInt32BE(16)!==size || bytes.readUInt32BE(20)!==size || sha256(bytes)!==expected) throw new Error('图标缓存文件校验失败');
    return {name, bytes};
  }));
  const suffix=randomBytes(8).toString('hex'), staged:string[]=[];
  try {
    for(const icon of icons){const path=join(output,`.${icon.name}.${suffix}.tmp`);await writeFile(path,icon.bytes,{flag:'wx'});staged.push(path);}
    for(let i=0;i<icons.length;i++)await rename(staged[i]!,join(output,icons[i]!.name));
  } finally {await Promise.all(staged.map(path=>rm(path,{force:true})));}
}
