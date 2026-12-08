import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {resolve, join} from 'node:path';
import {createHash} from 'node:crypto';

const output=process.argv[2];
if(!output)throw Error('Usage: bun scripts/build-preview-ui.ts <assets-directory>');
const root=resolve(import.meta.dir,'..'),target=resolve(output);
const sources=['templates/candidate-preview/view-expanded.tsx','templates/candidate-preview/view-model.tsx','design/themes/light/theme.json','design/themes/dark/theme.json'];
const contents=await Promise.all(sources.map(path=>readFile(join(root,path),'utf8')));
const style=contents[0]!.match(/<style>\{`([\s\S]*?)`\}<\/style>/)?.[1];
const mono=contents[1]!.match(/export const MONO='([^']+)'/)?.[1];
const glyphs=contents[1]!.match(/export const GLYPH=\{([\s\S]*?)\} as const/)?.[1];
if(!style||!mono||!glyphs)throw Error('Preview view source changed; update extraction before building');
const css=style.replaceAll('${MONO}',mono);
if(css.includes('${'))throw Error('Unresolved preview CSS expression');
const icons=Object.fromEntries([...glyphs.matchAll(/(\w+):'([^']+)'/g)].map(([,key,path])=>[key,path]));
const themeCss=contents.slice(2).map((text,index)=>{
  const {tokens}=JSON.parse(text);
  return `${index?':root[data-theme=dark]':':root'}{color-scheme:${index?'dark':'light'};${Object.entries(tokens).map(([key,value])=>`--wb-${key}:${String(value).replace(/var\(--(?!wb-)/g,'var(--wb-')}`).join(';')}}`;
}).join('\n');
await mkdir(target,{recursive:true});
await writeFile(join(target,'preview-player.css'),'/* Generated from the existing Worka preview view; edit its source. */\n'+css);
await writeFile(join(target,'theme.css'),'/* Generated from the existing Worka theme tokens. */\n'+themeCss+'\n');
await writeFile(join(target,'preview-ui.mjs'),'// Generated from the existing Worka preview view.\nexport const GLYPH='+JSON.stringify(icons)+';\n');
await writeFile(join(target,'preview-ui-source.json'),JSON.stringify({schemaVersion:1,sources:Object.fromEntries(sources.map((path,index)=>[path,createHash('sha256').update(contents[index]!).digest('hex')]))},null,2)+'\n');
console.log(JSON.stringify({output:target,generated:true,styleSource:'templates/candidate-preview/view-expanded.tsx'}));
