import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {realpathSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep,dirname,basename} from 'node:path';
import vm from 'node:vm';
import {optimizeResolution} from '../scripts/optimize-resolution.mjs';

test('shares directory work within a generation and observes a retargeted link in the next',
 {skip:!process.execArgv.includes('--expose-internals')},async t=>{
 const root=await fs.mkdtemp(join(tmpdir(),'worka-resolution-cache-'));
 t.after(async()=>{const actual=await fs.realpath(root);assert.equal(dirname(actual),await fs.realpath(tmpdir()));assert(basename(actual).startsWith('worka-resolution-cache-'));await fs.rm(actual,{recursive:true,force:true});});
 const a=join(root,'a'),b=join(root,'b'),link=join(root,'link');
 await fs.mkdir(a);await fs.mkdir(b);await fs.symlink(a,link,process.platform==='win32'?'junction':'dir');
 const require=createRequire(import.meta.url),utils=require('internal/fs/utils');
 const original=`function canonicalPath(path){try{return realpathSync(path)}catch{return resolve(path)}}
function prefixes(path){const configured=resolve(path)+sep,canonical=canonicalPath(path)+sep;return canonical===configured?[configured]:[configured,canonical]}
function compileResolution(resolution) {return resolution.map(prefixes)}
globalThis.compile=compileResolution;`;
 function compile(source){const scope={realpathSync,resolve,sep,createRequire:()=>()=>({requireBuiltin:()=>utils})};vm.runInNewContext(source.replaceAll('import.meta.url',JSON.stringify(import.meta.url)),scope);return scope.compile;}
 const baseline=compile(original),cached=compile(optimizeResolution(original)),paths=Array(40).fill(link);
 const binding=process.binding('fs'),lstat=binding.lstat;
 let calls=0;binding.lstat=function(...args){calls++;return Reflect.apply(lstat,this,args);};
 try {
   const expected=baseline(paths),baselineCalls=calls;calls=0;
   const actual=cached(paths),cachedCalls=calls;
   assert.equal(JSON.stringify(actual),JSON.stringify(expected));
   assert(baselineCalls>0);assert(cachedCalls<baselineCalls/2,`${cachedCalls} versus ${baselineCalls} filesystem lookups`);
 } finally {binding.lstat=lstat;}
 await fs.rm(link,{force:true});await fs.symlink(b,link,process.platform==='win32'?'junction':'dir');
 assert(cached([link])[0].includes(realpathSync(b)+sep));
 assert.equal(optimizeResolution(optimizeResolution(original)),optimizeResolution(original));
 assert.throws(()=>optimizeResolution('unsupported boot layout'),/Unsupported DSH/);
});
