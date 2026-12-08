import {test,expect} from 'bun:test';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localeWriter,readLocalePreference,localePreference,resolveLocale,desktopCopy} from '../src/locale';
test('desktop preference survives localhost changes and serializes concurrent writes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'worka-language-'));const path=join(root,'language.json');
 try {
  expect(await readLocalePreference(path)).toBe('system');
  const save=localeWriter(path);await Promise.all([save('EN-us'),save('zh-CN'),save('en')]);
  expect(await readLocalePreference(path)).toBe('en');
  expect(JSON.parse(await readFile(path,'utf8'))).toEqual({preference:'en'});
  expect(()=>localePreference('../bad')).toThrow();
  expect(resolveLocale('system',['en-US'])).toBe('en-US');
  expect(desktopCopy('en-US','重启工作台')).toBe('Restart workbench');
 }finally {await rm(root,{recursive:true,force:true});}
});
