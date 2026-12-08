import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { iconFingerprint, iconSizes, installIconCache, sha256 } from '../scripts/icon-cache';
import { html, trayHtml } from '../scripts/icon-inputs';
import theme from '../../../design/themes/light/theme.json';

const fingerprint=iconFingerprint(html,trayHtml,Buffer.from('renderer'),'44.4.3');
function png(size:number) {const bytes=Buffer.alloc(24);Buffer.from('89504e470d0a1a0a','hex').copy(bytes);bytes.writeUInt32BE(13,8);bytes.write('IHDR',12);bytes.writeUInt32BE(size,16);bytes.writeUInt32BE(size,20);return bytes;}
async function fixture() {
 const root=await mkdtemp(join(tmpdir(),'worka-icon-cache-')),cache=join(root,'cache'),output=join(root,'output');await mkdir(cache);await mkdir(output);
 const files:Record<string,string>={};for(const [name,size] of Object.entries(iconSizes)){const data=png(size);await writeFile(join(cache,name),data);files[name]=sha256(data);await writeFile(join(output,name),'old');}
 const manifest={version:1,fingerprint,files};await writeFile(join(cache,'manifest.json'),JSON.stringify(manifest));
 return {root,cache,output,manifest};
}
test('icon fingerprint changes with HTML, renderer or Electron version',()=>{
 expect(iconFingerprint(html,trayHtml,Buffer.from('renderer'),'44.4.3')).toBe(fingerprint);
 expect(iconFingerprint(html+'x',trayHtml,Buffer.from('renderer'),'44.4.3')).not.toBe(fingerprint);
 expect(iconFingerprint(html,trayHtml+'x',Buffer.from('renderer'),'44.4.3')).not.toBe(fingerprint);
 expect(iconFingerprint(html,trayHtml,Buffer.from('changed'),'44.4.3')).not.toBe(fingerprint);
 expect(iconFingerprint(html,trayHtml,Buffer.from('renderer'),'44.4.4')).not.toBe(fingerprint);
});
test('matching cache validates and installs all four expected icon bytes',async()=>{
 const f=await fixture();try{await installIconCache(f.cache,f.output,fingerprint);for(const name of Object.keys(iconSizes))expect(await readFile(join(f.output,name))).toEqual(await readFile(join(f.cache,name)));}finally{await rm(f.root,{recursive:true,force:true});}
});
test('cache fails closed without changing output when fingerprint, bytes, entries or dimensions differ',async()=>{
 for(const broken of ['fingerprint','bytes','entry','dimension'] as const){const f=await fixture();try{
  if(broken==='fingerprint')f.manifest.fingerprint='0'.repeat(64);
  if(broken==='bytes')await writeFile(join(f.cache,'tray.png'),png(36));
  if(broken==='entry')delete f.manifest.files['tray.png'];
  if(broken==='dimension'){const data=png(36);await writeFile(join(f.cache,'tray.png'),data);f.manifest.files['tray.png']=sha256(data);}
  await writeFile(join(f.cache,'manifest.json'),JSON.stringify(f.manifest));
  await expect(installIconCache(f.cache,f.output,fingerprint)).rejects.toThrow();
  for(const name of Object.keys(iconSizes))expect(await readFile(join(f.output,name),'utf8')).toBe('old');
 }finally{await rm(f.root,{recursive:true,force:true});}}
});
test('cache rejects a symlink even if the target has matching bytes',async()=>{
 const f=await fixture();try{const icon=join(f.cache,'tray.png'),data=await readFile(icon);await rm(icon);await writeFile(join(f.root,'other.png'),data);await symlink(join(f.root,'other.png'),icon);await expect(installIconCache(f.cache,f.output,fingerprint)).rejects.toThrow();}finally{await rm(f.root,{recursive:true,force:true});}
});

test('desktop and tray icon markup resolves the WorkaMark theme colors', () => {
  expect(html).toContain(`background:${theme.tokens.background}`);
  for (const markup of [html, trayHtml]) {
    expect(markup).not.toContain('undefined');
    const css = /<style>([\s\S]*?)<\/style>/.exec(markup)?.[1] ?? '';
    expect(css).toContain(`color:${theme.tokens.foreground}`);
    const variables = [...markup.matchAll(/var\((--[\w-]+)\)/g)].map(match => match[1]!);
    expect(variables.length).toBeGreaterThan(0);
    for (const variable of variables) {
      const token = variable.slice(2) as keyof typeof theme.tokens;
      expect(css).toContain(`${variable}:${theme.tokens[token]}`);
    }
  }
});
